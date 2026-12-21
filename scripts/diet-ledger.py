#!/usr/bin/env python3
"""Diet ledger (GitHub issue 905): the lines Loki ships, per language and per top-level folder, and the net change since the previous release.

"Shipped" means a file that git tracks at the ref and that package.json "files" lists (a directory entry, a glob such as docs/**/*.md, or a file),
minus any "!" entry: the same list npm packs from. Lines are newline counts of the committed blob (so the count is the release, not a working
tree). Language comes from the extension; a file with no extension is bash when its first line is a shell shebang. A file with a NUL byte
is binary and is counted as a file, not as lines. New file because no existing script counts shipped lines; the fates it is read against
live in docs/dev/release-checklist.md.

  scripts/diet-ledger.py [--ref REF] [--base TAG]     full report (default: HEAD against the newest release tag that is not REF)
  scripts/diet-ledger.py --line                       one line for the release notes
  scripts/diet-ledger.py --json                       the same numbers as JSON

Exit 0 when the report was computed; 2 when REF has no package.json. A missing base tag is not an error: the net change then reads "not computed".
"""

import argparse
import fnmatch
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TAG_RE = re.compile(r"^v\d+\.\d+\.\d+$")
EXT = {".py": "python", ".sh": "bash", ".bash": "bash", ".ts": "typescript", ".tsx": "typescript", ".js": "javascript", ".mjs": "javascript",
       ".cjs": "javascript", ".md": "markdown", ".json": "json", ".yml": "yaml", ".yaml": "yaml"}
LANGS = ("python", "bash", "typescript", "javascript", "markdown", "json", "yaml", "other")


def git(*args, raw=False, inp=None):
    r = subprocess.run(["git", "-C", str(ROOT), *args], capture_output=True, input=inp)
    return r if raw else r.stdout.decode("utf-8", "replace")


def glob_re(pat):
    """A package.json files glob as a regex: ** crosses directories, * and ? do not."""
    out, i = "", 0
    while i < len(pat):
        if pat.startswith("**/", i):
            out += "(?:.*/)?"
            i += 3
        elif pat.startswith("**", i):
            out += ".*"
            i += 2
        elif pat[i] == "*":
            out += "[^/]*"
            i += 1
        elif pat[i] == "?":
            out += "[^/]"
            i += 1
        else:
            out += re.escape(pat[i])
            i += 1
    return re.compile("^" + out + "$")


def shipped_matcher(files):
    inc, exc = [], []
    for f in files:
        (exc if f.startswith("!") else inc).append(f.lstrip("!").lstrip("./"))

    def one(p, path):
        if p.endswith("/"):
            return path.startswith(p)
        if any(c in p for c in "*?"):
            return bool(glob_re(p).match(path))
        return path == p or path.startswith(p + "/")

    return lambda path: any(one(p, path) for p in inc) and not any(one(p, path) for p in exc)


def language(path, head):
    ext = Path(path).suffix
    if ext in EXT:
        return EXT[ext]
    if not ext and re.match(rb"#!.*\b(ba)?sh\b", head):
        return "bash"
    return "other"


def count_ref(ref):
    """{path: (language, lines)} for every shipped file at ref; None when the ref has no package.json."""
    pj = git("show", f"{ref}:package.json")
    try:
        files = json.loads(pj)["files"]
    except (ValueError, KeyError):
        return None
    match = shipped_matcher(files)
    entries = []
    for line in git("ls-tree", "-r", "-z", "--full-tree", ref).split("\0"):
        if not line:
            continue
        meta, path = line.split("\t", 1)
        mode, kind, sha = meta.split()
        if kind == "blob" and mode != "120000" and match(path):
            entries.append((path, sha))
    out = {}
    proc = subprocess.Popen(["git", "-C", str(ROOT), "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    for path, sha in entries:
        proc.stdin.write(sha.encode() + b"\n")
        proc.stdin.flush()
        header = proc.stdout.readline().split()
        size = int(header[2])
        data = proc.stdout.read(size)
        proc.stdout.read(1)
        if b"\0" in data[:8000]:
            out[path] = ("binary", 0)
        else:
            out[path] = (language(path, data[:200]), data.count(b"\n") + (1 if data and not data.endswith(b"\n") else 0))
    proc.stdin.close()
    proc.wait()
    return out


def totals(files):
    by_lang = {l: 0 for l in LANGS}
    by_folder = {}
    binary = 0
    for path, (lang, n) in files.items():
        if lang == "binary":
            binary += 1
            continue
        by_lang[lang] += n
        if lang in ("python", "bash"):
            top = path.split("/", 1)[0] if "/" in path else "(root)"
            d = by_folder.setdefault(top, {"python": 0, "bash": 0})
            d[lang] += n
    return by_lang, by_folder, binary


def previous_release(ref):
    """The newest release tag that is an ancestor of ref and does not point at ref itself."""
    head = git("rev-parse", f"{ref}^{{commit}}").strip()
    tags = [t for t in git("tag", "--merged", ref, "--sort=-v:refname").split() if TAG_RE.match(t)]
    for t in tags:
        if git("rev-parse", f"{t}^{{commit}}").strip() != head:
            return t
    return None


def report(ref, base):
    cur = count_ref(ref)
    if cur is None:
        print(f"diet-ledger: {ref} has no package.json files list", file=sys.stderr)
        raise SystemExit(2)
    c_lang, c_folder, c_bin = totals(cur)
    base = base or previous_release(ref)
    prev = count_ref(base) if base else None
    p_lang = totals(prev)[0] if prev is not None else None
    d = {"ref": ref, "base": base if prev is not None else None, "total_lines": sum(c_lang.values()), "files": len(cur), "binary_files": c_bin,
         "by_language": c_lang, "by_folder": dict(sorted(c_folder.items(), key=lambda kv: -(kv[1]["python"] + kv[1]["bash"]))), "net": None}
    if p_lang is not None:
        d["net"] = {l: c_lang[l] - p_lang[l] for l in LANGS}
        d["net"]["total"] = d["total_lines"] - sum(p_lang.values())
        d["gross"] = gross(base, ref, set(cur) | set(prev))
    return d


def gross(base, ref, shipped):
    """Lines added and removed in the files shipped at either ref (git numstat), a companion to the net count."""
    added = removed = 0
    for line in git("diff", "--numstat", "--no-renames", base, ref).splitlines():
        a, r, path = line.split("\t", 2)
        if path in shipped and a != "-":
            added += int(a)
            removed += int(r)
    return {"added": added, "removed": removed}


def signed(n):
    return f"{n:+d}"


def line(d):
    bl = d["by_language"]
    s = (f"Diet ledger: shipped lines {d['total_lines']} (python {bl['python']}, bash {bl['bash']}, typescript {bl['typescript']}, "
         f"javascript {bl['javascript']}, other {d['total_lines'] - bl['python'] - bl['bash'] - bl['typescript'] - bl['javascript']})")
    if d["net"] is None:
        return s + "; net change not computed (no previous release tag in this checkout)."
    n = d["net"]
    return (s + f"; net change since {d['base']}: {signed(n['total'])} (python {signed(n['python'])}, bash {signed(n['bash'])}, "
            f"typescript {signed(n['typescript'])}); lines added {d['gross']['added']}, removed {d['gross']['removed']}.")


def text(d):
    out = [f"Shipped lines at {d['ref']} (files git tracks that package.json \"files\" lists): {d['total_lines']} in {d['files']} files"
           + (f", {d['binary_files']} binary not counted" if d["binary_files"] else "")]
    out.append("by language: " + ", ".join(f"{l} {d['by_language'][l]}" for l in LANGS if d["by_language"][l]))
    out.append("python and bash by top-level folder:")
    for top, v in d["by_folder"].items():
        out.append(f"  {top:<14} {v['python'] + v['bash']:>7}  (python {v['python']}, bash {v['bash']})")
    if d["net"] is None:
        out.append("net change: not computed (no previous release tag in this checkout)")
    else:
        n = d["net"]
        per = ", ".join(f"{l} {signed(n[l])}" for l in LANGS if n[l]) or "no language changed"
        out.append(f"net change since {d['base']}: {signed(n['total'])} lines ({per}); lines added {d['gross']['added']}, removed {d['gross']['removed']}")
    return "\n".join(out)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--ref", default="HEAD")
    ap.add_argument("--base", help="release tag to compare with (default: the newest release tag that is not --ref)")
    ap.add_argument("--line", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    d = report(a.ref, a.base)
    print(json.dumps(d, indent=2) if a.json else line(d) if a.line else text(d))
    return 0


if __name__ == "__main__":
    sys.exit(main())
