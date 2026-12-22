#!/usr/bin/env python
"""Calls the public functions of Python files with recorded inputs and writes what they did.

Loki runs it against the old system to record its behaviour, and against the new code to compare
(loki-ts/src/transform/replay.ts). The same file is copied into a repository beside the captured
tests, so a slice's tests run there without Loki (loki-ts/src/transform/prepare.ts).
It runs unmodified on CPython 2.7 and 3.x.

  py_calls.py --root DIR --cases IN --out OUT [--files a.py,b.py]
  py_calls.py --root DIR --check IN      compares with the recorded results; exits 1 and names what differs
  py_calls.py --root DIR --check IN --program FILE --runner NAME --switch VAR --new FILE
                                         the same for a program: runs FILE with VAR=new, once for each recorded run in IN
                                         (the lines with no entry), and compares exit code, standard output and files.
                                         Exits 1 when FILE (the switch) or the new program is missing or cannot be executed.

IN has one JSON object per line: {"case": id, "entry": "path/file.py:function", "args": [tagged],
"kwargs": {name: tagged}}. OUT starts with one header line {"runtime", "branches", "took"} and then
has one line per case, in order: {"case", "got": {...}} or {"case", "error": "<why it has no result>"},
with "unsupported" naming values that cannot be compared and "took" the branches the case reached in
--files. "got" holds "return" or "exc", "stdout", "files" (what the call wrote in its empty working
directory) and "changed" (arguments the call changed in place). A case with no entry is a run of the program and
is not for this file.

The entry "path/file.py:*" is about the file itself. With no arguments it returns the public names the file defines;
with a list of names and a list of those to compare by value it returns what each name is.

Each case runs in its own process, so one case never sees another one's state, and a case that exits
or crashes the interpreter ends only itself.

A tagged value names its type, because 1, 1.0, "1" and True are not the same behaviour:
  {"t": "none"} {"t": "bool", "v": true} {"t": "int", "v": "12"} {"t": "float", "v": "0.1"}
  {"t": "text", "v": "a"} {"t": "bytes", "v": "<base64>"} {"t": "list"|"tuple"|"set"|"frozenset", "v": [..]}
  {"t": "dict", "v": [[key, value], ..]} (pairs sorted by key, so key order is not compared)
  {"t": "decimal"|"datetime"|"date"|"time", "v": "<text>"}
  {"t": "object", "type": "<class>", "base": tagged, "v": {attribute: tagged}} for an instance
  {"t": "unsupported", "type": "<class>"} for anything else: never read as equal.

Branch counting is by line arcs. A one-line `if x: return y`, a conditional expression, and an `if`
that is the last statement of a function with no else are not seen, so the count can be too low.
"""
from __future__ import print_function

import ast
import base64
import datetime
import json
import os
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from decimal import Decimal

PY2 = sys.version_info[0] == 2
TEXT = unicode if PY2 else str  # noqa: F821
INTS = (int, long) if PY2 else (int,)  # noqa: F821
CASE_SECONDS = 60
MAX_DEPTH = 40
BASES = (dict, list, tuple, set, frozenset, TEXT, bytes, float) + INTS

_scrub = []
_unsupported = []


def canon(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False)


def scrub(text):
    """A path of this run (the copy of the tree, the case's folder) never counts as behaviour."""
    for path, token in _scrub:
        text = text.replace(path, token)
    return text


def tag_text(data):
    """Bytes as text when they are UTF-8, else tagged as bytes."""
    try:
        return {"t": "text", "v": scrub(data.decode("utf-8"))}
    except UnicodeDecodeError:
        return {"t": "bytes", "v": base64.b64encode(data).decode("ascii")}


def cannot(value):
    name = type(value).__name__
    _unsupported.append(name)
    return {"t": "unsupported", "type": name}


def tag(value, depth=0):
    kind = type(value)
    if depth > MAX_DEPTH:
        return cannot(value)
    if value is None:
        return {"t": "none"}
    if kind is bool:
        return {"t": "bool", "v": value}
    if kind in INTS:
        return {"t": "int", "v": str(int(value))}
    if kind is float:
        return {"t": "float", "v": repr(value)}
    if kind is TEXT:
        return {"t": "text", "v": scrub(value)}
    if kind is bytes or kind is bytearray:
        name = "bytes" if kind is bytes else "bytearray"
        return {"t": name, "v": base64.b64encode(bytes(value)).decode("ascii")}
    if kind is Decimal:
        return {"t": "decimal", "v": str(value)}
    if kind in (datetime.datetime, datetime.date, datetime.time):
        return {"t": kind.__name__, "v": value.isoformat()}
    if kind in (list, tuple):
        return {"t": kind.__name__, "v": [tag(x, depth + 1) for x in value]}
    if kind in (set, frozenset):
        return {"t": kind.__name__, "v": sorted((tag(x, depth + 1) for x in value), key=canon)}
    if kind is dict:
        pairs = [[tag(k, depth + 1), tag(v, depth + 1)] for k, v in value.items()]
        return {"t": "dict", "v": sorted(pairs, key=lambda kv: canon(kv[0]))}
    return tag_object(value, depth)


def tag_object(value, depth):
    """An instance: its class name, its attributes, and its value as the built-in type it extends."""
    kind = type(value)
    if isinstance(getattr(kind, "_member_map_", None), dict):
        return {"t": "object", "type": kind.__name__, "base": {"t": "none"}, "v": {"name": {"t": "text", "v": TEXT(value.name)}}}
    base = None
    if isinstance(value, BaseException):
        base = tag(tuple(value.args), depth + 1)
    for builtin in BASES:
        if base is None and isinstance(value, builtin):
            base = tag(builtin(value), depth + 1)
    attributes = getattr(value, "__dict__", None)
    if not isinstance(attributes, dict) or kind.__module__ in ("builtins", "__builtin__"):
        attributes = {}
    if base is None and not attributes:
        return cannot(value)
    shown = dict((TEXT(k), tag(v, depth + 1)) for k, v in attributes.items())
    return {"t": "object", "type": kind.__name__, "base": base or {"t": "none"}, "v": shown}


def untag(rec):
    kind = rec["t"]
    value = rec.get("v")
    if kind == "none":
        return None
    if kind == "bool":
        return bool(value)
    if kind == "int":
        return int(value)
    if kind == "float":
        return float(value)
    if kind == "text":
        return TEXT(value)
    if kind == "str":  # the plain string of whichever Python runs: what a caller's literal would be
        return value.encode("utf-8") if PY2 else value
    if kind in ("bytes", "bytearray"):
        data = base64.b64decode(value)
        return data if kind == "bytes" else bytearray(data)
    if kind == "decimal":
        return Decimal(value)
    if kind == "datetime":
        return datetime.datetime.strptime(value, "%Y-%m-%dT%H:%M:%S.%f" if "." in value else "%Y-%m-%dT%H:%M:%S")
    if kind == "date":
        return datetime.datetime.strptime(value, "%Y-%m-%d").date()
    if kind == "time":
        return datetime.datetime.strptime(value, "%H:%M:%S.%f" if "." in value else "%H:%M:%S").time()
    if kind in ("list", "tuple", "set", "frozenset"):
        make = {"list": list, "tuple": tuple, "set": set, "frozenset": frozenset}[kind]
        return make(untag(x) for x in value)
    if kind == "dict":
        return dict((untag(k), untag(v)) for k, v in value)
    raise ValueError("an input cannot be of kind %r" % (kind,))


# ---- branches ----

_TRY = tuple(getattr(ast, n) for n in ("Try", "TryExcept", "TryFinally") if hasattr(ast, n))
_DEFS = tuple(getattr(ast, n) for n in ("FunctionDef", "AsyncFunctionDef", "ClassDef") if hasattr(ast, n))


def branch_points(tree):
    """(decision line, line when true, line when false) for every if, for and while."""
    points = []

    def block(stmts, after):
        for i, stmt in enumerate(stmts):
            nxt = stmts[i + 1].lineno if i + 1 < len(stmts) else after
            if isinstance(stmt, (ast.If, ast.For, ast.While)):
                skip = stmt.orelse[0].lineno if stmt.orelse else nxt
                if skip is not None:
                    points.append((stmt.lineno, stmt.body[0].lineno, skip))
                block(stmt.body, nxt if isinstance(stmt, ast.If) else stmt.lineno)
                block(stmt.orelse, nxt)
            elif isinstance(stmt, _TRY):
                for part in [getattr(stmt, "body", []), getattr(stmt, "orelse", []), getattr(stmt, "finalbody", [])]:
                    block(part, nxt)
                for handler in getattr(stmt, "handlers", []):
                    block(handler.body, nxt)
            elif isinstance(stmt, _DEFS):
                block(stmt.body, None)
            elif isinstance(getattr(stmt, "body", None), list):
                block(stmt.body, nxt)

    block(tree.body, None)
    return points


class Branches(object):
    def __init__(self, root, files):
        self.arcs = set()
        self.known = {}
        self.points = []
        for rel in files:
            path = os.path.realpath(os.path.join(root, rel))
            self.known[path] = rel
            with open(path, "rb") as fh:
                found = branch_points(ast.parse(fh.read()))
            for line, yes, no in found:
                self.points.append(("%s:%d:true" % (rel, line), rel, line, yes))
                self.points.append(("%s:%d:false" % (rel, line), rel, line, no))

    def on(self):
        if self.known:
            sys.settrace(self._call)

    def _call(self, frame, event, _arg):
        name = frame.f_code.co_filename
        if name not in self.known:
            self.known[name] = self.known.get(os.path.realpath(name))
        rel = self.known[name]
        if event != "call" or rel is None:
            return None
        last = [None]

        def line(inner, what, _value):
            if what == "line":
                if last[0] is not None:
                    self.arcs.add((rel, last[0], inner.f_lineno))
                last[0] = inner.f_lineno
            return line

        return line

    def took(self):
        return sorted(name for name, rel, line, target in self.points if (rel, line, target) in self.arcs)


# ---- the names a file gives to its callers ----

_MISSING = object()


def defined(stmts, prefix=""):
    """Public names these statements define: functions, classes with their methods, and values."""
    for stmt in stmts:
        if isinstance(stmt, _DEFS):
            if not stmt.name.startswith("_"):
                yield prefix + stmt.name
                if isinstance(stmt, ast.ClassDef):
                    for name in defined([s for s in stmt.body if isinstance(s, _DEFS)], prefix + stmt.name + "."):
                        yield name
        elif isinstance(stmt, (ast.If, ast.With) + _TRY):
            parts = [getattr(stmt, part, []) for part in ("body", "orelse", "finalbody")]
            for part in parts + [h.body for h in getattr(stmt, "handlers", [])]:
                for name in defined(part, prefix):
                    yield name
        else:
            targets = getattr(stmt, "targets", []) if isinstance(stmt, ast.Assign) else [getattr(stmt, "target", None)]
            for target in targets if not isinstance(stmt, (ast.For, ast.While)) else []:
                for node in ast.walk(target) if target is not None else []:
                    if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store) and not node.id.startswith("_"):
                        yield prefix + node.id


def surface(module, path):
    def find(name):
        value = module
        for part in name.split("."):
            value = getattr(value, part, _MISSING)
        return value

    def look(names=None, by_value=()):
        if names is None:
            with open(path, "rb") as fh:
                return sorted(TEXT(n) for n in set(defined(ast.parse(fh.read()).body)) if find(n) is not _MISSING)
        out = {}
        for name in names:
            value = find(name)
            if value is _MISSING:
                out[name] = TEXT("nothing")
            elif type(value) is type or type(value).__name__ == "classobj" or isinstance(value, type):
                out[name] = TEXT("a class")
            elif callable(value):
                out[name] = TEXT("a function")
            else:
                tag(value)
                out[name] = (value,) if name in by_value and not _unsupported else TEXT("a value")
                del _unsupported[:]
        return out

    return look


# ---- one case, in its own process ----

def written_files(folder):
    out = {}
    for base, _dirs, names in os.walk(folder):
        for name in names:
            full = os.path.join(base, name)
            with open(full, "rb") as fh:
                out[os.path.relpath(full, folder).replace(os.sep, "/")] = tag_text(fh.read())
    return out


def child(fn, args, kwargs, branches, pipe):
    folder = os.path.realpath(tempfile.mkdtemp(prefix="loki-call-"))
    shown = tempfile.TemporaryFile()
    _scrub.append((folder, "{cwd}"))
    try:
        os.chdir(folder)
        null = os.open(os.devnull, os.O_RDWR)
        sys.stdout.flush()
        os.dup2(null, 0)
        os.dup2(shown.fileno(), 1)
        os.dup2(null, 2)
        given = dict((str(i), a) for i, a in enumerate(args))
        given.update(kwargs)
        before = dict((k, canon(tag(a))) for k, a in given.items())
        del _unsupported[:]
        got = {}
        branches.on()
        try:
            result = fn(*args, **kwargs)
            sys.settrace(None)
            got["return"] = tag(result)
        except KeyboardInterrupt:
            raise
        except BaseException as exc:  # SystemExit is behaviour too
            sys.settrace(None)
            got["exc"] = {"type": type(exc).__name__, "args": [tag(a) for a in getattr(exc, "args", ())]}
            shown_on = dict((TEXT(k), tag(v)) for k, v in getattr(exc, "__dict__", {}).items() if not k.startswith("_"))
            if shown_on:
                got["exc"]["v"] = shown_on
        sys.stdout.flush()
        after = dict((k, tag(a)) for k, a in given.items())
        changed = dict((k, a) for k, a in after.items() if canon(a) != before[k])
        if changed:
            got["changed"] = changed
        shown.seek(0)
        got["stdout"] = tag_text(shown.read())
        got["files"] = written_files(folder)
        line = {"got": got, "unsupported": sorted(set(_unsupported)), "took": branches.took()}
    finally:
        os.chdir("/")
        shutil.rmtree(folder, ignore_errors=True)
    data = canon(line).encode("ascii")
    while data:
        data = data[os.write(pipe, data):]


def run_case(fn, args, kwargs, branches):
    read_end, write_end = os.pipe()
    pid = os.fork()
    if pid == 0:
        try:
            os.setsid()
            os.close(read_end)
            child(fn, args, kwargs, branches, write_end)
        finally:
            os._exit(0)
    os.close(write_end)
    chunks = []
    due = time.time() + CASE_SECONDS
    late = False
    while True:
        ready = select.select([read_end], [], [], max(0, due - time.time()))[0]
        if not ready:
            late = True
            break
        data = os.read(read_end, 65536)
        if not data:
            break
        chunks.append(data)
    os.close(read_end)
    try:
        os.killpg(pid, signal.SIGKILL)  # what the call left running ends with it
    except OSError:
        pass
    os.waitpid(pid, 0)
    if late:
        return {"error": "no result after %d seconds" % CASE_SECONDS}
    text = b"".join(chunks).decode("ascii")
    return json.loads(text) if text else {"error": "the call ended the process"}


def load(root, rel):
    path = os.path.realpath(os.path.join(root, rel))
    top, name = os.path.split(os.path.splitext(path)[0])
    if name == "__init__":
        top, name = os.path.split(top)
    while os.path.isfile(os.path.join(top, "__init__.py")):
        top, parent = os.path.split(top)
        name = parent + "." + name
    for folder in (root, top):
        if folder not in sys.path:
            sys.path.insert(0, folder)
    __import__(name)
    module = sys.modules[name]
    source = os.path.realpath(os.path.splitext(getattr(module, "__file__", None) or "")[0] + ".py")
    if source != path:
        raise ImportError("another module named %s was loaded instead of %s" % (name, rel))
    return module


def results(root, cases, files=()):
    """Yields the header, then one result per case."""
    root = os.path.realpath(root)
    _scrub.append((root, "{tree}"))
    branches = Branches(root, files)
    modules = {}
    branches.on()
    for case in cases:
        rel = case["entry"].rpartition(":")[0]
        if rel in modules:
            continue
        try:
            modules[rel] = load(root, rel)
        except BaseException as exc:
            modules[rel] = "%s does not load: %s: %s" % (rel, type(exc).__name__, scrub(TEXT(exc)))
    sys.settrace(None)
    yield {"runtime": "Python " + sys.version.split()[0], "branches": sorted(p[0] for p in branches.points), "took": branches.took()}
    for case in cases:
        rel, _, name = case["entry"].rpartition(":")
        module = modules[rel]
        fn = None if isinstance(module, TEXT) or isinstance(module, str) else surface(module, os.path.join(root, rel)) if name == "*" else getattr(module, name, None)
        if fn is None or not callable(fn):
            why = module if fn is None and not hasattr(module, "__name__") else "%s has no function %s" % (rel, name)
            yield {"case": case["case"], "error": why}
            continue
        try:
            args = [untag(a) for a in case.get("args", [])]
            kwargs = dict((str(k), untag(v)) for k, v in case.get("kwargs", {}).items())
        except Exception as exc:
            yield {"case": case["case"], "error": "unreadable input: %s" % exc}
            continue
        line = run_case(fn, args, kwargs, branches)
        line["case"] = case["case"]
        yield line


def by_content(value):
    """Python 2 wrote text as bytes, so a slice captured there compares strings by their content."""
    if isinstance(value, list):
        return [by_content(v) for v in value]
    if not isinstance(value, dict):
        return value
    if value.get("t") == "bytes":
        return tag_text(base64.b64decode(value["v"]))
    return dict((k, by_content(v)) for k, v in value.items())


def differences(root, cases_file):
    """The recorded cases whose result is another one now, for the tests a slice leaves in the repository."""
    with open(cases_file) as fh:
        cases = [case for case in (json.loads(line) for line in fh if line.strip()) if case.get("entry")]
    out = []
    lines = results(root, cases)
    next(lines)
    for case, line in zip(cases, lines):
        shape = by_content if case.get("python2") else (lambda v: v)
        got = line.get("got")
        if got is None or line["unsupported"] or canon(shape(got)) != canon(shape(case["want"])):
            shown = line.get("error") or canon(got)
            out.append("%s(%s) gave %s, the old code gave %s" % (case["entry"], canon(case.get("args", [])), shown, canon(case["want"])))
    return out


def plain_text(data):
    """Bytes as text when they are UTF-8, else tagged as bytes (the paths are made the same by the caller, not here)."""
    try:
        return {"t": "text", "v": data.decode("utf-8")}
    except UnicodeDecodeError:
        return {"t": "bytes", "v": base64.b64encode(data).decode("ascii")}


def run_program(root, runner, program, case, switch):
    """One recorded run of a program: its exit code, standard output and every file in its folder, or the reason it has none."""
    folder = os.path.realpath(tempfile.mkdtemp(prefix="loki-run-"))
    try:
        for rel, body in sorted(case.get("files", {}).items()):
            path = os.path.realpath(os.path.join(folder, rel))
            if not path.startswith(folder + os.sep):
                return None, "the input file %s is outside the case's folder" % rel
            if not os.path.isdir(os.path.dirname(path)):
                os.makedirs(os.path.dirname(path))
            with open(path, "wb") as fh:
                fh.write(body.encode("utf-8"))
        env = dict(os.environ, TZ="UTC", LANG="C.UTF-8", LC_ALL="C.UTF-8", PYTHONHASHSEED="0", PYTHONDONTWRITEBYTECODE="1")
        env[switch] = "new"
        argv = [sys.executable if runner == "python" else runner, os.path.join(root, program)] + [a.encode("utf-8") if PY2 else a for a in case.get("args", [])]
        try:
            proc = subprocess.Popen(argv, cwd=folder, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, preexec_fn=os.setsid)
        except OSError as exc:
            return None, "%s: %s" % (runner, exc)
        late = []
        timer = threading.Timer(CASE_SECONDS, lambda: (late.append(1), os.killpg(proc.pid, signal.SIGKILL)))  # its children too: they hold its output open
        timer.start()
        try:
            out, _err = proc.communicate((case.get("stdin") or "").encode("utf-8"))
        finally:
            timer.cancel()
        if late:
            return None, "no result after %d seconds" % CASE_SECONDS
        if proc.returncode < 0:
            return None, "the program was stopped by signal %d" % -proc.returncode
        files = {}
        for base, _dirs, names in os.walk(folder):
            for name in names:
                full = os.path.join(base, name)
                if not os.path.isfile(full):
                    continue  # a link to nothing or a pipe: not compared, as in replay.ts
                with open(full, "rb") as fh:
                    files[os.path.relpath(full, folder).replace(os.sep, "/")] = plain_text(fh.read())
        got = canon({"exit": proc.returncode, "stdout": plain_text(out), "files": files})
        return json.loads(got.replace(canon(root)[1:-1], "{tree}").replace(canon(folder)[1:-1], "{cwd}")), None  # the paths as JSON writes them
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def program_differences(root, cases_file, runner, program, switch, new):
    """The recorded runs of a program whose result is another one with the new program, for the tests a command slice leaves in the repository.
    The switch is always set to the new side, and a missing or not executable new program is a difference: the old program never stands in for it."""
    root = os.path.realpath(root)
    for rel in (program, new):
        path = os.path.join(root, rel)
        if not os.path.isfile(path):
            return ["%s is missing" % rel]
        if rel == new and not os.access(path, os.X_OK):
            return ["%s cannot be executed" % rel]
    with open(cases_file) as fh:
        cases = [case for case in (json.loads(line) for line in fh if line.strip()) if not case.get("entry")]
    out = []
    for case in cases:
        got, error = run_program(root, runner, program, case, switch)
        shape = by_content if case.get("python2") else (lambda v: v)
        if got is None or canon(shape(got)) != canon(shape(case["want"])):
            out.append("%s with %s gave %s, the old program gave %s" % (program, canon(case.get("args", [])), error or canon(got), canon(case["want"])))
    return out


def main(argv):
    opts = dict(zip(argv[0::2], argv[1::2]))
    if "--check" in opts and "--program" in opts:
        found = program_differences(opts["--root"], opts["--check"], opts["--runner"], opts["--program"], opts["--switch"], opts["--new"])
        print("\n".join(found))
        return 1 if found else 0
    if "--check" in opts:
        found = differences(opts["--root"], opts["--check"])
        print("\n".join(found))
        return 1 if found else 0
    with open(opts["--cases"]) as fh:
        cases = [json.loads(line) for line in fh if line.strip()]
    files = [f for f in opts.get("--files", "").split(",") if f]
    with open(opts["--out"], "w") as fh:
        for line in results(opts["--root"], cases, files):
            fh.write(canon(line) + "\n")
            fh.flush()  # a forked case must not write this buffer again
    return 0


if __name__ == "__main__":
    sys.path.pop(0)  # this file's own folder is not part of the system under test
    sys.exit(main(sys.argv[1:]))
