#!/usr/bin/env bash
# Syntax gate: bash -n on every shipped shell script, ast parse on every shipped
# Python module, node --check on the JS entrypoints.
# Python is parsed with ast (not py_compile) so no __pycache__ is written into the tree.
#
# Planted defect used to prove this test can fail: append the line `if then fi`
# to providers/claude.sh (bash -n must name it), and separately append `def (:`
# to dashboard/__init__.py (the Python parse must name it). Both reverted with
# git checkout after the proof. The import check: append `import workspace` to autonomy/lib/backlog.py
# (13.43.0 deleted that module and left the import, so loki backlog did not start); it must name it. The SIGPIPE check: append `printf '%s\n' "$X" | grep -q x` to
# tests/min/typecheck.sh; it must name that file and line.

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need python3
need node
cd "$ROOT" || exit 2

echo "TEST: syntax of shipped shell, Python and JS"

sh_list="$T/sh.list"
{
    ls autonomy/*.sh autonomy/loki autonomy/lib/*.sh providers/*.sh bin/loki scripts/*.sh \
        tests/*.sh tests/min/*.sh claude/hooks/*.sh .github/actions/*/check.sh \
        plugins/loki-mode/scripts/*.sh .githooks/pre-push .githooks/pre-commit 2>/dev/null
} | sort -u > "$sh_list"

n=0; badlist=""
while IFS= read -r f; do
    n=$((n + 1))
    bash -n "$f" 2>"$T/err" || badlist="$badlist $f"
done < "$sh_list"
[ "$n" -gt 40 ] && ok "bash -n covers $n shell files" || bad "only $n shell files found (expected more than 40)"
[ -z "$badlist" ] && ok "bash -n clean" || bad "bash -n failed:$badlist"

# macOS /bin/bash is 3.2, and loki-ts runner/host_guard.ts spawns `bash` from PATH: a shipped script that only
# bash 4+ parses denies every command it judges there ("hook execution failed"). Every tracked shell file under a
# package.json "files" entry (sh or bash shebang, or .sh/.bash) must parse under /bin/bash 3.x. Where /bin/bash is
# not 3.x (Linux CI) the leg says so and is skipped.
# Planted defect: restore autonomy/hooks/validate-bash.sh from 7f2b0039f (its Python heredocs inside $( ));
# this leg must fail naming autonomy/hooks/validate-bash.sh:1495.
b32="$(/bin/bash -c 'echo "${BASH_VERSINFO[0]}"' 2>/dev/null)"
if [ "$b32" = 3 ]; then
    node -e 'const f=require("./package.json").files;process.stdout.write(f.filter(x=>!/[*]/.test(x)).join("\n"))' > "$T/pkg.paths"
    ship_n=0; ship_bad=""
    while IFS= read -r f; do
        case "$f" in
            *.sh|*.bash) ;;
            *) IFS= read -r l < "$f" 2>/dev/null || l=""; case "$l" in '#!'*bash*|'#!'*/sh|'#!'*' sh') ;; *) continue ;; esac ;;
        esac
        ship_n=$((ship_n + 1))
        printf '%s\n' "$f" >> "$T/ship.seen"
        /bin/bash -n "$f" 2>"$T/err32" || ship_bad="$ship_bad $f:$(sed -n 's/.*line \([0-9]*\).*/\1/p' "$T/err32" | sed -n 1p)"
    done < <(git ls-files -- $(cat "$T/pkg.paths") 'tests/detect-*.sh')
    # Coverage, not a count floor (deleting a script must not turn this red): every tracked script of the engine and the providers was checked.
    ship_miss="$(comm -23 <(git ls-files 'autonomy/*.sh' 'providers/*.sh' | sort) <(sort -u "$T/ship.seen"))"
    [ "$ship_n" -gt 0 ] && [ -z "$ship_miss" ] && [ -z "$ship_bad" ] && ok "/bin/bash 3.2 -n parses all $ship_n shipped shell files" || bad "/bin/bash 3.2 cannot parse ($ship_n checked):$ship_bad ${ship_miss:+not checked: $ship_miss}"
else
    printf '  SKIP: /bin/bash is %s, not 3.x: the shipped-shell bash 3.2 parse leg runs on macOS only\n' "${b32:-missing}"
fi

py_list="$T/py.list"
ls dashboard/*.py mcp/*.py autonomy/*.py autonomy/lib/*.py tools/*.py \
    api/*.py events/*.py magic/*.py magic/*/*.py swarm/*.py agents/*.py 2>/dev/null | sort -u > "$py_list"
py_out="$(python3 -I - "$py_list" <<'PY' 2>&1
import ast, sys
bad = []
files = [l.strip() for l in open(sys.argv[1]) if l.strip()]
for f in files:
    try:
        ast.parse(open(f, encoding="utf-8").read(), f)
    except SyntaxError as e:
        bad.append("%s:%s" % (f, e.lineno))
print("N=%d" % len(files))
print("BAD=" + " ".join(bad))
# an import outside a try names a module of Python, a file of this repository, or one of the two packages their own file asks a person to install
own = {n for f in files for n in (f.rsplit("/", 1)[-1][:-3], f.split("/")[0])}
def names(node, tried=False):
    for c in ast.iter_child_nodes(node):
        t = tried or isinstance(c, ast.Try)
        if isinstance(c, ast.Import) and not t: yield from ((a.name.split(".")[0], c.lineno) for a in c.names)
        elif isinstance(c, ast.ImportFrom) and not t and not c.level: yield c.module.split(".")[0], c.lineno
        yield from names(c, t)
known = own | set(getattr(sys, "stdlib_module_names", ())) | {"chromadb", "pytest"}
gone = [] if bad or not hasattr(sys, "stdlib_module_names") else ["%s:%d:%s" % (f, l, m) for f in files for m, l in names(ast.parse(open(f, encoding="utf-8").read())) if m not in known]
print("GONE=" + " ".join(gone))
PY
)"
py_n="$(printf '%s\n' "$py_out" | sed -n 's/^N=//p')"
py_bad="$(printf '%s\n' "$py_out" | sed -n 's/^BAD=//p')"
# Every tracked Python file of these folders is in the parsed list; a list that lost a folder is red and a deleted file is not.
py_miss="$(comm -23 <(git ls-files dashboard mcp autonomy tools api events magic swarm agents | grep -E '^((dashboard|mcp|autonomy|tools|api|events|magic|swarm|agents)/[^/]+|autonomy/lib/[^/]+|magic/[^/]+/[^/]+)\.py$' | sort) <(sort "$py_list"))"
[ "${py_n:-0}" -gt 0 ] && [ -z "$py_miss" ] && ok "python parse covers $py_n files" || bad "${py_n:-0} python files parsed, tracked ones not parsed: $py_miss"
[ -z "$py_bad" ] && ok "python parse clean" || bad "python syntax errors: $py_bad"
py_gone="$(printf '%s\n' "$py_out" | sed -n 's/^GONE=//p')"
grep -q '^GONE=' <<< "$py_out" && [ -z "$py_gone" ] && ok "every module a shipped Python file imports is there" || bad "imports of a module that is not there: ${py_gone:-the check did not run: $py_out}"

# SIGPIPE class (CI on Linux, 2026-11-16: decompose-and-intake.sh:699 and host-guard.sh:377): in a script running under pipefail (its own `set -o pipefail`,
# or tests/min/lib.sh), printf, echo or cat piped straight into grep -q or head lets the reader exit before the writer is done; the writer then dies of
# SIGPIPE and pipefail fails a check whose pattern matched. Feed the reader a here-string or a file instead (grep -q PAT <<< "$X", head -n N < FILE).
# Single-quoted text is blanked first, so a pipe inside a string the script writes out (a stub script) does not count.
sp_out="$(python3 -I - "$sh_list" <<'PY2' 2>&1
import re, sys
bad = []
PIPE = re.compile(r"\b(?:printf|echo|cat)\b[^|;&]*\|\s*(?:grep\s+(?:-[A-Za-z]*q[A-Za-z]*|--quiet)|head)\b")
for f in [l.strip() for l in open(sys.argv[1]) if l.strip()]:
    if not (f.startswith("tests/min/") or f.startswith("scripts/")): continue
    t = open(f, encoding="utf-8").read()
    if "pipefail" not in t and not re.search(r"lib\.sh", t): continue
    for i, line in enumerate(t.split("\n"), 1):
        code = re.sub(r"'[^']*'", "''", line)
        if code.lstrip().startswith("#"): continue
        if PIPE.search(code): bad.append("%s:%d" % (f, i))
print("BAD=" + " ".join(bad))
PY2
)"
sp_bad="$(sed -n 's/^BAD=//p' <<< "$sp_out")"
[ -z "$sp_bad" ] && ok "no printf, echo or cat piped into grep -q or head under pipefail (tests/min, scripts)" || bad "writer piped into an early-exit reader under pipefail (SIGPIPE on Linux): $sp_bad"

# Completions are generated from the command list; no hand copy or state store comes back.
left="$(git ls-files completions state; grep -nE '(completions|state)/|templates completions' package.json docker/Dockerfile docker/Dockerfile.sandbox .github/workflows/release.yml)"
[ -z "$left" ] && ok "completions/ and state/ are gone and no package, image or release list names them" || bad "completions/ or state/ is back: $left"

for j in bin/loki-mode.js bin/loki-postinstall.js; do
    check "node --check $j" node --check "$j"
done

finish
