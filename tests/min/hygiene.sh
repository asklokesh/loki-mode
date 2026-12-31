#!/usr/bin/env bash
# Hard repo rule: no emoji and no en or em dashes in any tracked or new text file
# (code, docs, UI strings, workflows). Scans every non-binary, non-vendored file
# for U+2013, U+2014 and the emoji ranges. Built output and fixtures that need the
# character are excluded by path (see EXCLUDES).
#
# Second check: every repo-relative path named in README.md, SKILL.md, CLAUDE.md,
# skills, references, docs and wiki markdown (backticked or linked, rooted at a
# top-level repo directory) must exist in git. Paths under tests/ count only when
# they look like repo tests (test-*, run-*, check-*, or a known test directory), so
# example paths for a user's own project (tests/users.test.ts) are not flagged;
# the allowlist below covers other user-side or illustrative paths.
#
# Third check: internal strategy never ships. No tracked file may sit under
# internal/ (the gitignored home for roadmap, moat, competitor and strategy docs),
# no tracked doc may be named like one (ROADMAP, BACKLOG, STRATEGY, MOAT,
# COMPETITIVE, SCORECARD), and no shipped markdown (README.md, SKILL.md, docs,
# references, skills, wiki) may use the internal words "moat", "8090" or
# "factory.ai". internal/ must stay gitignored.
#
# Fourth check: no shipped text (outside CHANGELOG.md) tells a user to run
# `claude login`, which the Claude CLI does not have; the command is
# `claude auth login`.
#
# Sixth check: claims Loki no longer makes never come back in shipped text (CHANGELOG.md keeps
# history verbatim; .gitignore names a generated directory): "tamper-evident" (the receipt is
# signed and `loki verify` re-checks it offline; the audit logs are hash-chained) and "HumanEval"
# (no benchmark figure) or a fixed agent count ("41 agent types", "41 specialized agent definitions", any number) in any tracked text; and no compliance claim ("SOC 2", "SOC2", "GDPR", any
# case) in user-facing text: every markdown file, agents/*.json, and the echo/printf lines of the
# bash CLI. No file is allowed. Code identifiers (the soc2/iso27001/gdpr report ids in src/audit,
# dashboard/server.py and swarm/) are not user-facing and are not scanned, and neither is a markdown
# line that is only a Python raw-string regex (r"..."), which matches a user's own task text. The
# report output itself names no framework: the three src/audit/compliance.js generators run on a
# small fixture and the JSON of each must not match SOC 2, GDPR, ISO 27001 or Type II. The
# always-HIGH regex in skills/model-selection.md must still match GDPR, HIPAA, SOC2 and PCI task
# text. Planted defects: add "tamper-evident" to README.md, then "41 specialized agent definitions" to
# docs/dev/project-structure.md, then "SOC2" to agents/types.json, then
# echo "GDPR ready" to autonomy/loki; each must be reported by file and line. Set reportType back
# to 'SOC2_TYPE_II' in src/audit/compliance.js; drop hipaa from the model-selection regex.
#
# Fifth check: every loki-ts/src path named in any tracked text file (code comments included, not
# only docs) exists, so a deleted module cannot live on as a pointer or a mirror note.
#
# Planted defects used to prove this test can fail: add one en dash (U+2013) to
# README.md, and separately one emoji (U+2705) to docs/INSTALLATION.md; each must be
# reported by file and line. For the path check, add the sentence "See
# `tests/test-plant.sh`." to README.md. For the fifth check, add to loki-ts/src/cli.ts a comment naming a
# file that does not exist under loki-ts/src (for example runner/plant_gone.ts, written with the prefix). For the internal check, add the word
# "moat" to docs/QUICKSTART.md, and separately create docs/ROADMAP-PLANT.md and
# `git add -f internal/plant.md`. For the login check, change "claude auth login"
# to "claude login" in loki-ts/src/util/run_summary.ts. Reverted afterwards.

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need python3
need node
cd "$ROOT" || exit 2

echo "TEST: no emoji, no en or em dashes"

out="$(python3 -I - <<'PY'
import re, subprocess, sys

# (kind, pattern): paths that are generated or must hold the character.
EXCLUDES = [
    ("suffix", ".min.js"), ("suffix", ".map"), ("suffix", ".lock"),
    ("contains", "/assets/"), ("contains", "/fixtures/"),
    ("exact", "tests/min/hygiene.sh"),
]
EMOJI = [
    (0x1F300, 0x1FAFF), (0x2600, 0x26FF),
    (0x2705, 0x2705), (0x2728, 0x2728), (0x274C, 0x274C), (0x274E, 0x274E),
    (0x2753, 0x2755), (0x2757, 0x2757), (0x2764, 0x2764),
    (0x1F000, 0x1F2FF), (0xFE0F, 0xFE0F),
]
RANGES = EMOJI + [(0x2013, 0x2013), (0x2014, 0x2014)]
BAD = re.compile("[" + "".join("%s-%s" % (chr(a), chr(b)) for a, b in RANGES) + "]")

def excluded(p):
    for kind, pat in EXCLUDES:
        if kind == "suffix" and p.endswith(pat): return True
        if kind == "prefix" and p.startswith(pat): return True
        if kind == "contains" and pat in "/" + p: return True
        if kind == "exact" and p == pat: return True
    return False

files = subprocess.check_output(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"]).decode().split("\0")
scanned, hits = 0, []
for p in files:
    if not p or excluded(p):
        continue
    try:
        data = open(p, "rb").read()
    except OSError:
        continue
    if b"\0" in data:
        continue
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        continue
    scanned += 1
    for n, line in enumerate(text.split("\n"), 1):
        m = BAD.search(line)
        if m:
            hits.append("%s:%d U+%04X" % (p, n, ord(m.group())))

print(("OK scanned %d files" % scanned) if scanned >= 300 else ("NO only %d files scanned (need 300 or more)" % scanned))
print("OK no U+2013, U+2014 or emoji codepoints" if not hits else "NO %d line(s) with dash or emoji codepoints: %s" % (len(hits), " ".join(hits[:20])))
PY
)"
while IFS= read -r l; do
    case "$l" in
        "OK "*) ok "${l#OK }" ;;
        "NO "*) bad "${l#NO }" ;;
        *) [ -n "$l" ] && bad "unexpected output: $l" ;;
    esac
done <<< "$out"

paths_out="$(python3 -I - <<'PY'
import os, re, subprocess
ROOTS = ["tests", "scripts", "docs", "skills", "loki-ts", "benchmarks", "eval", "examples", "demo", "references", "autonomy",
         "providers", "tools", "wiki", "packages", "dashboard", "deploy", "vscode-extension"]
ALLOW = [r"^deploy/loki-", r"^deploy/pipeline$", r"^docs/(comments|prd\.md|api\.html|AGENTS\.md)$", r"^\.github/", r"^wiki/My-Page\.md$",
         r"^dashboard/(terminal|static/?)$", r"^scripts/CI$", r"^loki-ts/runner$", r"^loki-ts/dist(/.*)?$", r"^packages/control-plane/ui/dist(/.*)?$",  # built at publish time, not tracked
         r"^tests/(a\.py|Quick|monitoring|unit/?|load\.js)$", r"^autonomy/hooks/$"]
TEST_REPO = re.compile(r"^tests/(test[-_][^/]*|run-[^/]*|check-[^/]*|(moat|managed|managed_memory|real-run|workspace|commands|fixtures|cli|council|memory|e2e|plugins|dashboard)(/.*)?)$")
tracked = [f for f in subprocess.check_output(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"]).decode().split("\0") if f]
tset = set(tracked)
dirs = {"/".join(t.split("/")[:i]) for t in tracked for i in range(1, len(t.split("/")))}
docs = [t for t in tracked if t.endswith(".md")
        and (t in ("README.md", "SKILL.md", "CLAUDE.md", "loki-ts/data/skill-guide.md") or t.startswith(("skills/", "references/", "docs/", "wiki/")))]
rx = re.compile(r"(?<![A-Za-z0-9_./~$-])((?:%s)/[A-Za-z0-9_./@+-]*[A-Za-z0-9_/])" % "|".join(ROOTS))
bad = []
for f in docs:
    for n, line in enumerate(open(f, encoding="utf-8").read().split("\n"), 1):
        for m in rx.finditer(line):
            p = m.group(1).rstrip(".")
            q = p.rstrip("/")
            if any(c in p for c in "*<>{}") or "..." in p or q in tset or q in dirs:
                continue
            if os.path.normpath(os.path.join(os.path.dirname(f), p)) in tset:
                continue
            if any(re.search(a, p) for a in ALLOW) or (p.startswith("tests/") and not TEST_REPO.match(p)):
                continue
            bad.append("%s:%d %s" % (f, n, p))
print(("OK checked %d markdown files, every named repo path exists" % len(docs)) if not bad
      else "NO %d dangling path(s): %s" % (len(bad), " ".join(bad[:15])))
PY
)"
case "$paths_out" in
    "OK "*) ok "${paths_out#OK }" ;;
    *) bad "${paths_out#NO }" ;;
esac

# Every loki-ts/src path named anywhere (code comments included, not only docs) must exist: a deleted module
# must not live on as a pointer or a "mirrors X" note. CHANGELOG.md is history; built bundles and lock files are skipped.
srcpaths_out="$(python3 -I - <<'PY'
import os, re, subprocess
tracked = [f for f in subprocess.check_output(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"]).decode().split("\0") if f]
tset = set(tracked)
dirs = {"/".join(t.split("/")[:i]) for t in tracked for i in range(1, len(t.split("/")))}
SKIP = re.compile(r"^(CHANGELOG\.md|benchmarks/h2h/results/)|node_modules/|package-lock\.json$|\.lock$")
rx = re.compile(r"(?<![A-Za-z0-9_.~$/-])(loki-ts/src/[A-Za-z0-9_./-]*[A-Za-z0-9_])")
bad, n_files = [], 0
for f in tracked:
    if SKIP.search(f) or not os.path.isfile(f):
        continue
    try:
        txt = open(f, encoding="utf-8").read()
    except (UnicodeDecodeError, OSError):
        continue
    n_files += 1
    for n, line in enumerate(txt.split("\n"), 1):
        for m in rx.finditer(line):
            q = m.group(1).rstrip(".")
            if q not in tset and q not in dirs:
                bad.append("%s:%d %s" % (f, n, q))
print(("OK checked %d text files, every named loki-ts/src path exists" % n_files) if not bad
      else "NO %d dangling loki-ts/src path(s): %s" % (len(bad), " ".join(bad[:15])))
PY
)"
case "$srcpaths_out" in
    "OK "*) ok "${srcpaths_out#OK }" ;;
    *) bad "${srcpaths_out#NO }" ;;
esac

# Every link inside the repository opens: a relative target, a GitHub address of this repository's main, a wiki [[page]] and the
# heading an anchor names. Planted defects: point the #loki-verify-pr-and-loki-start-pr-url link of docs/exit-codes.md at #loki-verify-prs, and add [[No Such Page]] to wiki/Home.md.
links_out="$(python3 -I - <<'PY'
import os, re, subprocess, urllib.parse
tracked = [f for f in subprocess.check_output(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"]).decode().split("\0") if f]
tset = set(tracked)
dirs = {"."} | {"/".join(t.split("/")[:i]) for t in tracked for i in range(1, len(t.split("/")))}
SKIP = re.compile(r"^(vendor/|benchmarks/|tests/|CHANGELOG\.md)|node_modules/")
HERE = re.compile(r"https?://(?:github\.com/asklokesh/loki-mode/(?:blob|tree)/main/|raw\.githubusercontent\.com/asklokesh/loki-mode/main/)([^?]*)$")
def prose(f):
    fence = False
    for n, line in enumerate(open(f, encoding="utf-8", errors="replace").read().split("\n"), 1):
        if line.lstrip().startswith(("```", "~~~")):
            fence = not fence
        elif not fence:
            yield n, line
def slug(h):
    h = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", h)
    h = "".join(x if i % 2 else re.sub(r"<[^>]+>", "", x) for i, x in enumerate(h.split("`")))  # <x> in a code span is text
    return re.sub(r"[^\w\- ]", "", h.strip().lower()).replace(" ", "-")
def anchors(f):
    seen, out = {}, set()
    for _, line in prose(f):
        m = re.match(r"\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$", line)
        if m:
            a = slug(m.group(1)); k = seen.get(a, 0); seen[a] = k + 1; out.add(a if not k else "%s-%d" % (a, k))
        out.update(x.lower() for x in re.findall(r'(?:id|name)="([^"]+)"', line))
    return out
bad, count = [], 0
for f in tracked:
    if not f.endswith(".md") or SKIP.search(f) or not os.path.isfile(f):
        continue
    for n, line in prose(f):
        line = re.sub(r"`[^`]*`", "``", line)
        links = re.findall(r"\]\(\s*<?([^)\s>]+)", line) + re.findall(r'(?:href|src|srcset)="([^"]+)"', line) + re.findall(r"^\s*\[[^\]^]+\]:\s*(\S+)", line)
        if f.startswith("wiki/"):
            for w in re.findall(r"\[\[([^\]]+)\]\]", line):
                count += 1
                if "wiki/%s.md" % w.split("|")[-1].split("#")[0].strip().replace(" ", "-") not in tset:
                    bad.append("%s:%d [[%s]]" % (f, n, w))
        for u in links:
            here = HERE.match(u)
            if not here and (re.match(r"[A-Za-z][A-Za-z0-9+.-]*:|//|\{|\$", u) or re.fullmatch(r"[A-Z]+_[A-Z_]+", u)):
                continue
            count += 1
            path, _, frag = (here.group(1) if here else u).partition("#")
            path = urllib.parse.unquote(path.split("?")[0])
            q = f if not path else path.lstrip("/") if here or path.startswith("/") else os.path.normpath(os.path.join(os.path.dirname(f), path))
            q = q.rstrip("/") or "."
            if f.startswith("wiki/") and q not in tset and q + ".md" in tset:
                q += ".md"
            if q not in tset and q not in dirs:
                bad.append("%s:%d %s" % (f, n, u))
            elif frag and q.endswith(".md") and not re.match(r"L\d", frag) and urllib.parse.unquote(frag).lower() not in anchors(q):
                bad.append("%s:%d %s (no such heading)" % (f, n, u))
print(("OK %d links inside the repository open" % count) if not bad else "NO %d broken link(s): %s" % (len(bad), " ".join(bad[:15])))
PY
)"
case "$links_out" in
    "OK "*) ok "${links_out#OK }" ;;
    *) bad "${links_out#NO }" ;;
esac

internal_out="$(python3 -I - <<'PY'
import re, subprocess
files = [f for f in subprocess.check_output(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"]).decode().split("\0") if f]
bad = []
bad += ["tracked under internal/: " + f for f in files if f.startswith("internal/")]
NAME = re.compile(r"(ROADMAP|BACKLOG|STRATEGY|MOAT|COMPETITIVE|SCORECARD)[^/]*\.(md|html|txt|json)$", re.I)
bad += ["internal-looking doc name: " + f for f in files if NAME.search(f.split("/")[-1])]
WORD = re.compile(r"\bmoat\b|\b8090\b|factory\.ai", re.I)
shipped = [f for f in files if f.endswith(".md") and (f in ("README.md", "SKILL.md", "loki-ts/data/skill-guide.md") or f.startswith(("docs/", "references/", "skills/", "wiki/")))]
for f in shipped:
    try:
        text = open(f, encoding="utf-8").read()
    except OSError:
        continue
    for n, line in enumerate(text.split("\n"), 1):
        if WORD.search(line):
            bad.append("internal word in %s:%d" % (f, n))
if subprocess.run(["git", "check-ignore", "-q", "internal/x.md"]).returncode != 0:
    bad.append("internal/ is not gitignored")
print(("OK no internal strategy docs or words in %d shipped markdown files; internal/ is ignored" % len(shipped)) if not bad
      else "NO %d internal-strategy leak(s): %s" % (len(bad), "; ".join(bad[:10])))
PY
)"
case "$internal_out" in
    "OK "*) ok "${internal_out#OK }" ;;
    *) bad "${internal_out#NO }" ;;
esac

login_out="$(python3 -I - <<'PY'
import re, subprocess
# The Claude CLI has no `login` subcommand: `claude login` starts a session with
# the prompt "login". The command is `claude auth login`. CHANGELOG.md keeps
# history verbatim; the built bundle is shipped, so it is scanned too.
BAD = re.compile(r"(?<![-\w])claude login\b|[\"']claude[\"'],\s*[\"']login[\"']")
files = [f for f in subprocess.check_output(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"]).decode().split("\0")
         if f and f not in ("CHANGELOG.md", "tests/min/hygiene.sh")]
hits, scanned = [], 0
for f in files:
    try:
        data = open(f, "rb").read()
    except OSError:
        continue
    if b"\0" in data:
        continue
    text = data.decode("utf-8", "replace")
    scanned += 1
    for n, line in enumerate(text.split("\n"), 1):
        if BAD.search(line):
            hits.append("%s:%d" % (f, n))
print(("OK no shipped text says claude login without auth (%d files)" % scanned) if not hits
      else "NO %d line(s) say claude login (use claude auth login): %s" % (len(hits), " ".join(hits[:15])))
PY
)"
case "$login_out" in
    "OK "*) ok "${login_out#OK }" ;;
    *) bad "${login_out#NO }" ;;
esac

claims_out="$(python3 -I - <<'PY'
import re, subprocess
CLAIMS = [(re.compile(r"tamper-evident", re.I), ()), (re.compile(r"HumanEval"), (".gitignore",)), (re.compile(r"\b\d+ (specialized |specialist )?agent (types?|roles?|definitions?|personas?)\b", re.I), ())]
COMPLIANCE = re.compile(r"SOC ?2|GDPR", re.I)
TASK_REGEX = re.compile(r'\s*r"[^"]*",?\s*$')
def user_facing(f, line):
    if f.endswith(".md") and TASK_REGEX.match(line):
        return False
    if f.endswith(".md") or (f.startswith("agents/") and f.endswith(".json")):
        return True
    return f == "autonomy/loki" and re.match(r"\s*(echo|printf)\b", line) is not None
files = [f for f in subprocess.check_output(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"]).decode().split("\0")
         if f and f not in ("CHANGELOG.md", "tests/min/hygiene.sh")]
hits, scanned = [], 0
for f in files:
    try:
        data = open(f, "rb").read()
    except OSError:
        continue
    if b"\0" in data:
        continue
    text = data.decode("utf-8", "replace")
    scanned += 1
    for n, line in enumerate(text.split("\n"), 1):
        for rx, allowed in CLAIMS:
            if f not in allowed and rx.search(line):
                hits.append("%s:%d (%s)" % (f, n, rx.pattern))
        if COMPLIANCE.search(line) and user_facing(f, line):
            hits.append("%s:%d (compliance claim)" % (f, n))
print(("OK no shipped text claims tamper-evident or a HumanEval figure, and no user-facing text makes a SOC 2, SOC2 or GDPR claim (%d files)" % scanned) if not hits
      else "NO %d line(s) bring back a dropped claim: %s" % (len(hits), " ".join(hits[:15])))
PY
)"
case "$claims_out" in
    "OK "*) ok "${claims_out#OK }" ;;
    *) bad "${claims_out#NO }" ;;
esac

# #1001: every public page that speaks to a company says that nothing is certified, until a report exists; and no page says the opposite.
cert_out="$(python3 -I - <<'PY'
import re, subprocess
PAGES = ["README.md", "SECURITY.md", "docs/index.html", "docs/overview.html", "docs/SUPPORT.md", "docs/security-controls.md", "wiki/Home.md", "wiki/Enterprise-Features.md"]
SAID = re.compile(r"holds no security certification|Nothing here is certified")
CLAIM = re.compile(r"\b(?:is|are|fully|now|been) (?:security[- ])?(?:certified|accredited)\b|\b(?:certified|compliance|audit)[- ]ready\b|\b(?:certified|compliant) (?:by|with|under|to) ", re.I)
def text(f):
    return open(f, encoding="utf-8", errors="replace").read()
missing = [f for f in PAGES if not SAID.search(text(f))]
files = [f for f in subprocess.check_output(["git", "ls-files", "-z", "*.md", "*.html"]).decode().split("\0") if f and f != "CHANGELOG.md" and not f.startswith(("tests/", "benchmarks/", "eval/"))]
claims = ["%s:%d" % (f, n) for f in files for n, line in enumerate(text(f).split("\n"), 1) if CLAIM.search(line) and not re.search(r"\bnothing\b|\bno\b|\bnot\b|WCAG", line, re.I)]
print("OK every page for companies says nothing is certified, and none of %d pages claims it" % len(files) if not missing and not claims
      else "NO missing on: %s; claims at: %s" % (", ".join(missing) or "none", ", ".join(claims[:15]) or "none"))
PY
)"
case "$cert_out" in
    "OK "*) ok "${cert_out#OK }" ;;
    *) bad "${cert_out#NO }" ;;
esac

# Retired label words (issue 892). Labels follow definition version 1 (docs/PROOF-PASSPORT.md): VERIFIED, TESTED, NOT PROVEN, FAILED. The words they replaced
# may stand only in the one reader of older records (loki-ts/src/engine10/types.ts RETIRED_LABELS and currentLabel) and in CHANGELOG.md, which keeps history. Every
# other shipped file is read: code, docs, the plugin, the workflows. Benchmarks hold sealed records, tests hold old receipts on purpose. The plugin's old result
# line is on the list too, and so is the name of the verify-pr route that is not part of version 1. Planted faults (each seen red, 2026-12-21): the old word for
# NOT PROVEN in README.md; "Verified by" followed by the product name in packages/loki-seal/README.md; a second line with the old word in types.ts.
retired_out="$(python3 -I - <<'PY'
import re, subprocess
OLD = re.compile(r"(?<![-\w])PARTIAL(?![-\w])|READY[ _]FOR[ _]REVIEW|Not [Vv]erified by Loki|Verified by Loki|base-test (?:route|rule)")
SKIP = re.compile(r"^(CHANGELOG\.md$|benchmarks/|tests/|\.gitleaksignore$)|(^|/)(package-lock\.json|bun\.lock)$")
READER = "loki-ts/src/engine10/types.ts"
HUB = "packages/control-plane/ui/src/lib/model.ts" # the Hub page's copy of the reader (labelWord): the browser bundle does not import the engine
files = [f for f in subprocess.check_output(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"]).decode().split("\0") if f and not SKIP.search(f)]
hits, reader, scanned = [], 0, 0
for f in files:
    try:
        data = open(f, "rb").read()
    except OSError:
        continue
    if b"\0" in data:
        continue
    scanned += 1
    for n, line in enumerate(data.decode("utf-8", "replace").split("\n"), 1):
        m = OLD.search(line)
        if not m:
            continue
        if f == READER and ("RETIRED_LABELS" in line or line.startswith(" *")):
            reader += 1
            continue
        if f == HUB and (line.startswith(" *") or line.startswith("/**") or "return" in line):
            continue
        hits.append("%s:%d (%s)" % (f, n, m.group()))
if reader == 0:
    hits.append(READER + " (the reader of older records is gone)")
print(("OK no shipped text uses a retired label word outside the reader of older records (%d files)" % scanned) if not hits
      else "NO %d line(s) use a retired label word: %s" % (len(hits), " ".join(hits[:15])))
PY
)"
case "$retired_out" in
    "OK "*) ok "${retired_out#OK }" ;;
    *) bad "${retired_out#NO }" ;;
esac

report_out="$(node -e '
var c = require(process.argv[1]);
var entries = [
  { seq: 1, timestamp: "2026-01-01T00:00:00Z", who: "agent-a", what: "agent_start", metadata: { containsPii: true, dataType: "logs" } },
  { seq: 2, timestamp: "2026-01-01T00:00:01Z", who: "agent-b", what: "test_run" },
];
var rx = /SOC ?2|GDPR|ISO ?27001|Type II/i;
var hits = [];
["generateSoc2Report", "generateIso27001Report", "generateGdprReport"].forEach(function (n) {
  var m = JSON.stringify(c[n](entries, {})).match(rx);
  if (m) hits.push(n + " (" + m[0] + ")");
});
console.log(hits.length ? "NO audit report output names a framework: " + hits.join(" ") : "OK the three audit report generators name no compliance framework in their output");
' "$ROOT/src/audit/compliance.js" 2>&1)"
case "$report_out" in
    "OK "*) ok "${report_out#OK }" ;;
    *) bad "${report_out#NO }" ;;
esac

tier_out="$(python3 -I - <<'PY'
import re
text = open("skills/model-selection.md", encoding="utf-8").read()
block = re.search(r"ALWAYS_HIGH_PATTERNS = \[(.*?)\]\n", text, re.S)
pats = re.findall(r'r"([^"]*)"', block.group(1)) if block else []
tasks = ["add GDPR consent banner", "add HIPAA audit logging", "SOC2 evidence export", "PCI card storage"]
miss = [t for t in tasks if not any(re.search(p, t, re.I) for p in pats)]
print(("OK the always-HIGH regex in skills/model-selection.md matches GDPR, HIPAA, SOC2 and PCI task text (%d patterns)" % len(pats))
      if pats and not miss else "NO always-HIGH regex misses: %s" % (", ".join(miss) or "no patterns found"))
PY
)"
case "$tier_out" in
    "OK "*) ok "${tier_out#OK }" ;;
    *) bad "${tier_out#NO }" ;;
esac

[ ! -e "$ROOT/action.yml" ] && ! grep -rqE --exclude-dir=archive 'uses: asklokesh/loki-mode@' "$ROOT/docs" "$ROOT/README.md" \
    && ok "no review Action ships: no root action.yml and no doc teaches uses: asklokesh/loki-mode@<tag>" || bad "the removed review Action is still present or still documented"

CW="$ROOT/deploy/docker-compose/loki-watch.yml"
grep -q '^name: loki-watch' "$CW" && grep -q '"issues", "watch", "\${LOKI_WATCH_REPO:?' "$CW" && grep -q 'LOKI_WATCH_SETUP_GIT: "1"' "$CW" && grep -q 'GH_TOKEN: "\${GH_TOKEN:?' "$CW" && ! grep -qE '^[[:space:]]+ports:' "$CW" \
    && grep -q 'loki-watch.yml' "$ROOT/docs/DOCKER.md" && grep -q 'no-follow-up' "$ROOT/docs/DOCKER.md" && grep -q '^## Verified mode' "$ROOT/docs/v10/GUIDE.md" \
    && ! grep -q 'loki backlog "\${GITHUB_REPOSITORY}"' "$ROOT/docs/v10/GUIDE.md" \
    && ok "watch deploy: the Compose file runs issues watch for the repository named in .env, refuses to start without the two credentials, opens no port, and the guides name it, the follow-up switch and verified mode" \
    || bad "the watch Compose file or its docs are missing a required line"


# Skill hand-off (plan row 5): the "Loki Mode" skill entry runs the Loki 10 engine, it does not
# run an in-session loop. SKILL.md is a short stub for `loki help skill`; the guide it prints must name the hand-off, follow and receipt
# commands, and carry none of the legacy loop's state files. Every `loki start ...` example and every
# flag in its table must route to engine10 through the real router (autonomy/route.sh), and each
# flag it says the engine refuses must be refused. Planted defects: add "Read .loki/state/orchestrator.json"
# to the guide (text leg fails); change the issue example to `loki start --detach 123` (it routes as a
# brief, the input leg fails); add `--model` to the accepted-flags table (route leg fails); drop `--model`
# from the refused-flags sentence (route leg fails).
skill_out="$(python3 -I - <<'PY2'
import re
s = open("loki-ts/data/skill-guide.md", encoding="utf-8").read()
bad = []
stub = open("SKILL.md", encoding="utf-8").read()
n = stub.count("\n")
if n >= 40: bad.append("SKILL.md is %d lines (limit 39): it only asks the program for the guide" % n)
if "loki help skill" not in stub or "npm install -g loki-mode" not in stub: bad.append("SKILL.md does not ask the program for its guide or say how to install it")
for w in (".loki/proofs", "orchestrator.json", "queue/pending.json", "RARV", "session.json"):
    if w in s: bad.append("legacy loop text present: " + w)
for w in ("loki start --detach", "loki status", "loki verify", "loki answer", "loki cancel", "loki_v10_run", "loki_v10_status", "loki_v10_verify", ".loki/runs/<run-id>/receipt.json"):
    if w not in s: bad.append("hand-off text missing: " + w)
print(("OK SKILL.md (%d lines) asks the program and its guide hands off to the engine and names no legacy loop state" % n) if not bad else "NO " + "; ".join(bad))
PY2
)"
case "$skill_out" in "OK "*) ok "${skill_out#OK }" ;; *) bad "${skill_out#NO }" ;; esac

SK="$T/skill-route"; mkdir -p "$SK" && git -C "$SK" init -q && printf '# T\n\nadd x\n' >"$SK/prd.md"
skill_route() { # skill_route ARGS... -> "<rc> <engine> <input type>"
    (cd "$SK" && env -u LOKI_ENGINE -u LOKI_PROVIDER bash -c '. "$1/providers/loader.sh"; . "$1/autonomy/route.sh"; shift; loki_route_dispatch route start "$@" 2>&1; printf "\nrc=%s\n" "$?"' _ "$ROOT" "$@") \
        | awk '/^engine:/{e=$2} /^input:/{i=$2} /^rc=/{r=substr($0,4)} END{print r, e, i}'
}
skill_ex="$(python3 -I - <<'PY2'
import re, shlex
s = open("loki-ts/data/skill-guide.md", encoding="utf-8").read()
for c in re.findall(r"\x60(loki start --detach [^\x60]+)\x60", s):
    print("\x1f".join(shlex.split(c)[2:]))
PY2
)"
n_ex=0; ex_bad=""
while IFS= read -r line; do
    [ -n "$line" ] || continue
    IFS=$'\x1f' read -r -a skill_args <<<"$line"
    set -- "${skill_args[@]}"
    r="$(skill_route "$@")"; n_ex=$((n_ex + 1))
    case "${*: -1}:$r" in
        *owner/repo#*:"7 engine10 issue"|*jira:*:"7 engine10 issue"|*prd.md:"7 engine10 prd"|*" "*:"7 engine10 task") ;;
        *) ex_bad="$ex_bad [$* -> $r]" ;;
    esac
done <<EOF
$skill_ex
EOF
[ "$n_ex" -ge 4 ] && [ -z "$ex_bad" ] && ok "skill guide: all $n_ex loki start examples route to engine10 with the input kind the table names" \
    || bad "skill guide examples: $n_ex found, mis-routed:$ex_bad"
# The accepted-flags table is read from SKILL.md itself; N and DUR placeholders get sample values.
skill_flags="$(python3 -I - <<'PY2'
import re
s = open("loki-ts/data/skill-guide.md", encoding="utf-8").read()
part = s.split("Flags the engine accepts", 1)[1].split("\n\n", 2)[1]
for cell in re.findall(r"^\| \x60(--[^\x60]+)\x60 \|", part, re.M):
    print(" ".join({"N": "5", "DUR": "90m"}.get(w, w) for w in cell.split()))
PY2
)"
fl_bad=""; n_fl=0
while IFS= read -r f; do
    [ -n "$f" ] || continue
    n_fl=$((n_fl + 1))
    # shellcheck disable=SC2086
    r="$(skill_route "add a hello function" $f)"; [ "${r% *}" = "7 engine10" ] || fl_bad="$fl_bad [$f -> $r]"
done <<EOF
$skill_flags
EOF
[ "$n_fl" -ge 4 ] || fl_bad="$fl_bad [only $n_fl accepted flags found in the table]"
for f in "--model x/y" "--parallel"; do # --isolation worktree runs (ISOLATION #232); docker is container since 11.238.0
    grep -q -e "${f%% *}" loki-ts/data/skill-guide.md || fl_bad="$fl_bad [${f%% *} not named as refused]"
    # shellcheck disable=SC2086
    r="$(skill_route "add a hello function" $f)"; [ "${r%% *}" = "8" ] || fl_bad="$fl_bad [$f not refused: $r]"
done
[ -z "$fl_bad" ] && ok "skill guide flags: the $n_fl it lists route to engine10 and the two it calls refused exit as a usage error" || bad "skill guide flags:$fl_bad"
HOME="$SK" bash "$ROOT/bin/loki" help skill 2>/dev/null </dev/null | head -n1 | grep -q "^# Loki skill guide, version $(cat "$ROOT/VERSION")\$" \
    && ok "loki help skill prints the guide of this version" || bad "loki help skill does not print the guide of this version"

# Code hidden behind a trailing comment: a `//` added in the middle of a packed line removes every field after it, and nothing fails.
# fixtures/comment-swallow.ts reads comment ranges from the TypeScript parser. Planted defect (fails this leg, run 2026-12-09): moving
# the `// review S4` comment in packages/control-plane/src/server/changes.ts back onto the line before `lastRunId:`.
if [ -f "$ROOT/loki-ts/node_modules/typescript/lib/typescript.js" ]; then
    # shellcheck disable=SC2046
    sw="$(cd "$ROOT" && bun tests/min/fixtures/comment-swallow.ts "$ROOT" $(git ls-files loki-ts/src packages/control-plane/src packages/control-plane/ui/src | grep -E '\.tsx?$') 2>&1)"
    case "$sw" in
        *"hits 0 in "*) ok "no code sits behind a trailing comment (${sw##*hits 0 in })" ;;
        *) bad "code hidden behind a trailing comment: $(printf '%s\n' "$sw" | awk 'NR <= 5 { printf "%s ", $0 }')" ;;
    esac
else
    echo "SKIP: comment-swallow check (typescript is not installed under loki-ts/node_modules)"
fi

# A python -c block in the bash CLI imports a module that is in the tree. `loki secrets validate` once imported dashboard.secrets (gone) with the
# error sent to /dev/null, so the command printed "unavailable" on every machine. Since the dashboard folder is gone the modules are in autonomy/lib, and each
# block that imports the project registry puts that folder on its path first. Planted defect: rename project_registry in one block of autonomy/loki, or take
# "autonomy", "lib" out of one block's sys.path line.
imp_bad=""
for m in $(grep -ohE 'import [a-z_]+ as registry' "$ROOT"/autonomy/loki | awk '{print $2}' | sort -u); do
    [ -f "$ROOT/autonomy/lib/$m.py" ] || imp_bad="$imp_bad $m"
done
imp_n="$(grep -cE '^ *import project_registry as registry$' "$ROOT/autonomy/loki")"
imp_p="$(grep -cE "^sys\.path\.insert\(0, os\.path\.join\(os\.environ\.get\(.*, [\"']autonomy[\"'], [\"']lib[\"']\)\)\$" "$ROOT/autonomy/loki")"
[ "$imp_n" -gt 0 ] && [ "$imp_n" = "$imp_p" ] || imp_bad="$imp_bad ($imp_n imports of the project registry, $imp_p paths to it)"
[ -z "$imp_bad" ] && ok "every module of autonomy/lib the bash CLI imports as its registry exists and is on the path" || bad "the bash CLI imports a module that is not in the tree:$imp_bad"

# #922 incident runbook for a reported false VERIFIED: the runbook names the step that publishes the cause and the calibration set, the report template exists and links to
# it, the README links to both, and the dry run is recorded. Plant: delete the README line that links docs/INCIDENT-RUNBOOK.md, or drop "Publish the cause" from the runbook.
rb_bad=""
[ -f "$ROOT/docs/INCIDENT-RUNBOOK.md" ] || rb_bad="$rb_bad [no runbook]"
grep -q 'Publish the cause' "$ROOT/docs/INCIDENT-RUNBOOK.md" 2>/dev/null && grep -q 'tests/min/false-verified.sh' "$ROOT/docs/INCIDENT-RUNBOOK.md" && grep -q 'Where the public note goes' "$ROOT/docs/INCIDENT-RUNBOOK.md" || rb_bad="$rb_bad [runbook lacks the step that publishes the cause, the calibration row or the public note place]"
grep -q 'docs/INCIDENT-RUNBOOK.md' "$ROOT/.github/ISSUE_TEMPLATE/false_verified.md" 2>/dev/null || rb_bad="$rb_bad [report template missing or does not link the runbook]"
grep -q 'docs/INCIDENT-RUNBOOK.md' "$ROOT/README.md" && grep -q 'template=false_verified.md' "$ROOT/README.md" || rb_bad="$rb_bad [README does not link the runbook and the report template]"
[ -s "$ROOT/docs/dev/incident-dry-run.md" ] || rb_bad="$rb_bad [dry run not recorded]"
[ -z "$rb_bad" ] && ok "false VERIFIED runbook: the published cause, the report template, the README link and the dry run record are all there" || bad "false VERIFIED runbook:$rb_bad"
# Plants: restore the blank report link on the launch page; take the install markers out of the README.
grep -q 'issues/new?template=false_verified.md' "$ROOT/docs/launch.html" && ! grep -q 'issues/new"' "$ROOT/docs/launch.html" && grep -q 'Claude Code only' "$ROOT/docs/launch.html" && grep -q '<!-- generated:install -->' "$ROOT/README.md" && ok "public pages: the launch page reports through the form; the plugin names its limit; README has the install block" || bad "public pages: report form, plugin limit or install markers"


# The launch page (docs/launch.html, #921): it says what the plan fixes, claims nothing on the not-claimed list, and stays a marked draft while a number or a
# recording is owed. Planted defects (each seen red on this leg): "certified" added to a sentence outside the not-claimed list; "robots" removed with parts owed;
# data-lead="app" while the app gate count is owed; 25.9% changed to 26%.
lp="$(python3 -I - "$ROOT/docs/launch.html" <<'PY'
import re, sys
raw = open(sys.argv[1], encoding="utf-8").read()
page = re.sub(r"<!--.*?-->|<style>.*?</style>", " ", raw, flags=re.S)
not_claimed = re.search(r'<section id="not-claimed">.*?</section>', page, re.S)
text = lambda h: re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", h)).strip()
bad, whole = [], text(page)
need = ["Describe it. Loki builds it, puts it live, and proves every line works.", "Loki shows exactly what it ran, before and after, and what would prove the rest", "Using Loki on your own machine is free",
        "This is a preview, not production", "Nothing here is certified", "under 25.9%", "under 4.9%", '"Works with Loki" means', "Before real people use a preview"]
bad += ["missing: " + n for n in need if n not in whole]
left = re.sub(r'<section id="not-claimed">.*?</section>', " ", page, flags=re.S)
for w in (r"better than", r"cheaper", r"certified", r"supported", r"production-ready", r"company", r"organi[sz]ation", r"transform", r"no engineering team", r"guarantee", r"any model"):
    for m in re.finditer(w, text(left), re.I):
        around = text(left)[max(0, m.start() - 60):m.end() + 60]
        if w == "company" and "Whoever answers for data in your company" in around:
            continue
        bad.append("claims or hints: " + around)
if not not_claimed or len(re.findall("<li>", not_claimed.group(0))) < 5:
    bad.append("the not-claimed list is gone or short")
owed = re.findall(r'data-owed="([^"]+)"', page)
draft = "Draft, not published." in whole and 'content="noindex"' in raw
if owed and not draft:
    bad.append("parts are owed (%d) and the page is not marked as a draft" % len(owed))
if any("app" in o for o in owed) and '<body data-lead="app"' in raw:
    bad.append("the app flow leads while its gate or recording is owed")
print("ok %d" % len(owed) if not bad else "; ".join(bad))
PY
)"
case "$lp" in "ok "*) ok "launch page: it says what it must, claims nothing on the not-claimed list, and ${lp#ok } parts still owed keep it a draft" ;; *) bad "launch page: $lp" ;; esac

# The demand test (#926): its signals, thresholds and reading day are in the prediction file, as counts, before launch day.
dm="$(python3 -I - "$ROOT/benchmarks/sets/PREDICTIONS.json" <<'PY'
import datetime as dt, json, sys
g = [x for x in json.load(open(sys.argv[1]))["gates"] if x.get("gate") == "demand"]
ok = len(g) == 1 and len(g[0]["bars"]) >= 3 and all(isinstance(b.get("min"), int) and b["min"] > 0 for b in g[0]["bars"].values()) and set(g[0]["how_counted"]) == set(g[0]["bars"]) \
    and (dt.date.fromisoformat(g[0]["read_on"]) - dt.date.fromisoformat(g[0]["launch_day"])).days == 28 and "Company" in g[0]["decides"]
print("ok" if ok else "incomplete")
PY
)"
[ "$dm" = ok ] && (cd "$ROOT" && printf '{"company_inquiries": 6}' > "$T/demand.json" && python3 -I benchmarks/sets/custody.py report --set demand-after-launch --counts "$T/demand.json" | grep -q "company_inquiries: bar >= 5, result 6 -> within the bar") \
    && ok "demand test: signals, thresholds as counts, how each is counted and the reading day are in the prediction file, and custody.py report reads the result against them" || bad "demand test: $dm"

# ---- Vendor-name guard: no hosting, database or chat vendor name in loki-ts/src outside ship/adapters, cli/registry.ts and the
# files listed in tests/min/fixtures/vendor-names.txt. The first line of that list is its count; the list may only shrink.
# Planted defect: add the word vercel to a comment in loki-ts/src/util/atomic.ts (red: new file); remove a listed file's last vendor name (red: listed file no longer names one); raise a path above the count (red).
echo "TEST: vendor names stay inside adapters"
vendor_re='\b(neon|supabase|planetscale|vercel|netlify|heroku|cloudflare|railway|render\.com|fly\.io|postgres|postgresql|mysql|mongodb|dynamodb|slack|discord|microsoft teams)\b'
vn_list="$ROOT/tests/min/fixtures/vendor-names.txt"
vn_found="$(grep -rliE "$vendor_re" loki-ts/src --include='*.ts' | grep -v '^loki-ts/src/ship/adapters/' | grep -v '^loki-ts/src/cli/registry.ts$' | sed 's#^loki-ts/src/##' | sort)"
vn_listed="$(tail -n +2 "$vn_list" | sed '/^$/d' | sort)"
vn_count="$(head -n 1 "$vn_list")"
vn_new="$(comm -23 <(printf '%s\n' "$vn_found" | sed '/^$/d') <(printf '%s\n' "$vn_listed"))"
vn_gone="$(comm -13 <(printf '%s\n' "$vn_found" | sed '/^$/d') <(printf '%s\n' "$vn_listed"))"
vn_n="$(printf '%s\n' "$vn_listed" | sed '/^$/d' | wc -l | tr -d ' ')"
[ -z "$vn_new" ] && ok "no file outside the adapters names a vendor that is not on the list ($(printf '%s\n' "$vn_found" | sed '/^$/d' | wc -l | tr -d ' ') files found)" || bad "a vendor name is in a file that is not on the list: $(printf '%s' "$vn_new" | tr '\n' ' ')"
[ -z "$vn_gone" ] && ok "every listed file still names a vendor" || bad "a listed file no longer names a vendor, remove it from the list and lower the count: $(printf '%s' "$vn_gone" | tr '\n' ' ')"
[[ "$vn_count" =~ ^[0-9]+$ ]] && [ "$vn_n" -le "$vn_count" ] && ok "the list holds $vn_n files, no more than its first line ($vn_count)" || bad "the list holds $vn_n files, more than its first line says ($vn_count)"

# ---- Every test file parses: a file cut short by a merge runs none of its rows and looks like a file with no rows.
# Planted defect: delete the last line of tests/min/fixtures/control-hub.ts.
echo "TEST: every test file parses"
(cd "$ROOT" && bun -e '
const T = { ts: new Bun.Transpiler({ loader: "ts" }), tsx: new Bun.Transpiler({ loader: "tsx" }) }; let n = 0, bad = "";
for (const f of new Bun.Glob("tests/min/**/*.{ts,tsx}").scanSync(".")) { n++; try { T[f.endsWith("x") ? "tsx" : "ts"].transformSync(await Bun.file(f).text()); } catch { bad += ` ${f}`; } }
console.log(bad || (n > 100 ? "ok" : `only ${n} files read`));') > "$T/parse.txt" 2>&1
[ "$(cat "$T/parse.txt")" = ok ] && ok "every test file parses" || bad "a test file does not parse: $(head -c 300 "$T/parse.txt")"

# ---- Every name the Hub's page code exports is named somewhere else, in ui/src or in a test.
# Planted defect: add `export const plantedDeadName = 1;` to packages/control-plane/ui/src/lib/real.ts. This file is not read as a test: it holds the names it lets stay.
echo "TEST: no Hub export that nothing names"
(cd "$ROOT" && bun -e '
const word = /[A-Za-z_$][\w$]*/g, seen = new Map(), tested = new Set(), lib = [];
// labelTone, workTone, workLabelText word a label; deleteView is a road not finished.
const keep = new Set("labelTone workTone workLabelText deleteView".split(" "));
for (const f of new Bun.Glob("packages/control-plane/ui/src/**/*.{ts,tsx}").scanSync(".")) { const s = await Bun.file(f).text(); for (const w of s.match(word) ?? []) seen.set(w, (seen.get(w) ?? 0) + 1); if (/ui\/src\/(api\.ts|lib\/[^/]+\.ts)$/.test(f)) lib.push(s); }
for (const f of new Bun.Glob("tests/**/*.{ts,tsx,sh,py,js,mjs}").scanSync(".")) if (!f.endsWith("min/hygiene.sh")) for (const w of (await Bun.file(f).text()).match(word) ?? []) tested.add(w);
const dead = lib.flatMap((s) => [...s.matchAll(/^export (?:async )?(?:function|const|let|interface|type|class|enum) ([A-Za-z_$][\w$]*)/gm)].map((m) => m[1])).filter((n) => seen.get(n) === 1 && !tested.has(n) && !keep.has(n));
console.log(lib.length > 3 ? dead.join(" ") || "ok" : "page code not read");') > "$T/dead.txt" 2>&1
[ "$(cat "$T/dead.txt")" = ok ] && ok "every Hub export is named somewhere else" || bad "exported and named nowhere: $(head -c 300 "$T/dead.txt")"

# ---- Every list of work the Hub links to by a word is a list the router knows: any other word is read as the id of one piece of work and the page says it went wrong.
# Planted defect: write "#work/merged" in packages/control-plane/ui/src/components/Repo.tsx.
echo "TEST: every link to a list of work names a list"
(cd "$ROOT" && bun -e '
const router = await Bun.file("packages/control-plane/ui/src/lib/router.ts").text(), known = new Set([/WORK_STATES = \[([^\]]*)\]/, /WORK_TABS = \[([^\]]*)\]/].flatMap((re) => [...re.exec(router)[1].matchAll(/"(\w+)"/g)].map((m) => m[1]))), bad = []; let n = 0;
for (const g of ["packages/control-plane/ui/src/**/*.{ts,tsx}", "packages/control-plane/src/**/*.ts", "loki-ts/src/**/*.ts"]) for (const f of new Bun.Glob(g).scanSync(".")) if (!f.includes("/ui/src/dev/")) for (const m of (await Bun.file(f).text()).matchAll(/["`]#work\/([a-z]+)["`?]/g)) { n++; if (!known.has(m[1])) bad.push(`${f} ${m[1]}`); }
console.log(bad.join(", ") || (known.size > 5 && n > 0 ? "ok" : `read ${known.size} lists and ${n} links`));') > "$T/lists.txt" 2>&1
[ "$(cat "$T/lists.txt")" = ok ] && ok "every link to a list of work names a list" || bad "a link names no list: $(head -c 300 "$T/lists.txt")"

# ---- One reader of a result: a surface takes a run's word from readResult (CP/integrity.ts) or a receipt's from outcomeOf; a file that works one out itself is on the list below.
# The list is pinned: a new entry fails the row, and so does an entry that no longer matches.
# Planted defect: add `r.verdict === "VERIFIED"` to packages/control-plane/src/server/routes/lines.ts.
echo "TEST: no surface works a result out by itself"
(cd "$ROOT" && bun -e '
const CP = "packages/control-plane/src/server/", E = "loki-ts/src/commands/";
const ALLOW = {
  [CP + "runs.ts"]: "the writer of the row: only a stored VERIFIED is read again",
  [CP + "routes/verify.ts"]: "the reader of the receipt file",
  [CP + "routes/metrics.ts"]: "reads a receipt file in a repository folder with outcomeOf, no row at hand",
  [CP + "routes/cost_ledger.ts"]: "reads a receipt file in a repository folder with outcomeOf, no row at hand",
  [CP + "routes/start.ts"]: "compares a signed composite with the approval it answers, not a stored run",
  [CP + "routes/decisions.ts"]: "verifies the receipt file again itself before a decision that rests on it",
  [E + "proof.ts"]: "the one receipt reader of the command line (sealedRead)",
  [E + "issues_run.ts"]: "reads a receipt comment or file with readVerdict to carry its open findings on",
  [E + "issues_combine.ts"]: "judges a combined receipt it is about to write, not a stored run",
  [E + "verify_pr.ts"]: "the pull request check makes its own result, not a stored run",
  [E + "memory.ts"]: "a memory unit, not a run",
};
const PINNED = 11, seen = new Set(), bad = [];
for (const [dir, g] of [["packages/control-plane/src/server", "**/*.ts"], ["packages/control-plane/ui/src", "**/*.{ts,tsx}"], ["loki-ts/src/mcp", "**/*.ts"], ["loki-ts/src/commands", "**/*.ts"]]) for (const p of new Bun.Glob(g).scanSync(dir)) {
  const f = `${dir}/${p}`, s = await Bun.file(f).text();
  if (!/effectiveVerdict\(/.test(s) && !/^\s*(?:import|export)\b[^;]*?\b(?:readVerdict|outcomeOf)\b[^;]*?\bfrom\b/m.test(s) && !/verdict["\x27]?\]?\s*===?\s*["\x27]VERIFIED["\x27]/.test(s)) continue;
  seen.add(f);
  if (!ALLOW[f]) bad.push(`${f} is not on the list`);
}
for (const f of Object.keys(ALLOW)) if (!seen.has(f)) bad.push(`${f} no longer matches`);
if (Object.keys(ALLOW).length !== PINNED) bad.push(`the list holds ${Object.keys(ALLOW).length} files, pinned ${PINNED}`);
console.log(bad.join(", ") || "ok");') > "$T/oneword.txt" 2>&1
[ "$(cat "$T/oneword.txt")" = ok ] && ok "every surface takes a result from one reader, or is on the list with its reason" || bad "a result is worked out off the list: $(head -c 300 "$T/oneword.txt")"

# The report over past runs adds no weight to a run: no module the run's entry points can reach (static and dynamic imports, type imports left out)
# is the report or the improve command. Run again with one planted import, which must be seen.
graph="$(python3 -I - "$ROOT/loki-ts/src" <<'PY'
import os, re, sys
src = sys.argv[1]
seeds = ["engine10/supervisor.ts", "commands/start.ts"] + [d + "/" + f for d in ("engine10/stages", "runner") for f in os.listdir(os.path.join(src, d)) if f.endswith(".ts")]
def reach(planted):
    seen, todo = set(), [os.path.join(src, s) for s in seeds]
    while todo:
        f = todo.pop()
        if f in seen or not os.path.isfile(f) or os.path.relpath(f, src).startswith(".."): continue # the Hub is its own process
        seen.add(f)
        text = re.sub(r'^\s*(import|export) type [^;]*;', '', open(f).read(), flags=re.M)
        if planted and f.endswith("engine10/supervisor.ts"): text += '\nawait import("../metrics/improve_causes.ts");'
        for m in re.finditer(r'(?:\bfrom\s+|\bimport\s*\(\s*|^\s*import\s+)["\'](\.[^"\']+)["\']', text, re.M):
            todo.append(os.path.normpath(os.path.join(os.path.dirname(f), m.group(1))))
    return sorted(os.path.relpath(f, src) for f in seen if os.path.relpath(f, src) in ("metrics/improve_causes.ts", "commands/improve.ts"))
leaf = not re.search(r'^import ', open(os.path.join(src, "measures/stages.ts")).read(), re.M)
print("%s|%s|%s" % (",".join(reach(False)) or "none", ",".join(reach(True)) or "none", "leaf" if leaf else "imports"))
PY
)"
[ "$graph" = "none|metrics/improve_causes.ts|leaf" ] && ok "a run can reach no report code, a planted import is seen, and measures/stages.ts imports nothing" || bad "import graph of a run: $graph"
# One way: the report writes nothing, and no file that decides a check, a label or a receipt reads it or a person's marks.
oneway="$(cd "$ROOT/loki-ts/src" && { grep -nE '\b(writeFileSync|appendFileSync|atomicWriteText|renameSync|rmSync|mkdirSync)\b' metrics/improve_causes.ts measures/stages.ts
    grep -nE 'improve_causes|improve_data|readMarks|labels\.jsonl' engine10/closure.ts engine10/label_v2.ts engine10/hold_labels.ts engine10/proof_rerun.ts util/label_gate.ts engine10/stages/*.ts; } 2>&1)"
[ -z "$oneway" ] && ok "the report writes nothing and nothing that decides a label reads it or a mark" || bad "one way: $oneway"

# No driver reaches the person's home folder, also when run by hand: each imports fixtures/home-guard.ts before anything else. The sample repositories and
# loop/tool-server.ts (copied alone into a repository) are not drivers.
unguarded="$(python3 -I - "$ROOT/tests/min/fixtures" <<'PY'
import os, sys
base, out = sys.argv[1], []
for at, dirs, names in os.walk(base):
    dirs[:] = [d for d in dirs if d != "node_modules"]
    for n in names:
        p = os.path.join(at, n); rel = os.path.relpath(p, base)
        if not n.endswith((".ts", ".js", ".mjs", ".cjs")) or rel.startswith(("context/", "e2e/repo/", "fn-steps-smoke/")) or rel in ("loop/tool-server.ts", "home-guard.ts"): continue
        line = next((l for l in open(p, encoding="utf-8") if not l.startswith(("#!", "// @ts-"))), "")
        if line.strip() != 'import "%shome-guard.ts";' % ("../" * rel.count(os.sep) or "./"): out.append(rel)
print(" ".join(sorted(out)))
PY
)"
[ -z "$unguarded" ] && ok "every fixture driver imports the home guard first" || bad "drivers without the home guard: $unguarded"
# Planted: a stand-in for the person's home, never the real one.
mkdir -p "$T/standin" "$T/holes-guard"
planted="$(HOME="$T/standin" LOKI_TEST_PERSON_HOME="$T/standin" bun --no-env-file --config=/dev/null "$ROOT/tests/min/fixtures/control-holes.ts" "$ROOT" "$T/holes-guard" 2>&1)"; planted_rc=$?
[ "$planted_rc" = 64 ] && [ ! -e "$T/standin/.loki" ] && [ -z "$(ls -A "$T/holes-guard")" ] && ok "a driver started with the person's home refuses and writes nothing" || bad "planted person home: rc=$planted_rc $(printf '%s' "$planted" | head -2)"
left="$(LOKI_LEG=one bash -c '. "$1/tests/min/lib.sh" >/dev/null 2>&1; printf "%s" "${LOKI_LEG-gone}"' _ "$ROOT" 2>/dev/null)"
[ "$left" = gone ] && ok "a suite never runs only some legs because LOKI_LEG was left set" || bad "LOKI_LEG reaches a suite: $left"
has "the refusal says why" "$planted" "test driver refused: HOME is the person's own home folder"
found="$(bun --no-env-file --config=/dev/null -e 'console.log((await import(process.argv[1])).accountHome())' "$ROOT/tests/min/fixtures/home-guard.ts" 2>&1)"
[ "$found" = "$(eval "printf %s ~$(id -un)")" ] && [ "$found" != "$HOME" ] && ok "the guard reads the account's home, not HOME" || bad "account home under a throwaway HOME: $found"

# scripts/select-tests.sh --run: every global guard row and the R0 "run everything" script must exist, or every run fails.
gone="$(awk -F'\t' '!/^#/ && NF > 1 {print $2}' "$ROOT/scripts/global-guards.tsv" | while IFS= read -r p; do [ -e "$ROOT/$p" ] || printf '%s ' "$p"; done)"
r0="$(sed -n '/^ *R0:ALL)/,/;;/s/^ *bash \([^ ]*\).*/\1/p' "$ROOT/scripts/select-tests.sh")"
rows="$(grep -c '^[a-z]' "$ROOT/scripts/global-guards.tsv")"
[ "$rows" -gt 0 ] && [ -z "$gone" ] && [ -n "$r0" ] && [ -f "$ROOT/$r0" ] && ok "select-tests: every global guard target and the R0 script exist" || bad "select-tests: rows=$rows missing='$gone' R0='$r0'"

# The replaced opening line stays gone, case ignored; CHANGELOG.md is history. The bracket keeps this file out of its own match.
opening="$(git -C "$ROOT" grep -n -i 'verifiable software [f]actory' -- . ':!CHANGELOG.md' 2>&1)"
[ -z "$opening" ] && ok "the replaced opening line is in no tracked file but CHANGELOG.md" || bad "replaced opening line: $opening"

# Every fixture driver is run: by a suite or a workflow (by name, or through a loop or glob), or by a driver that is itself run. A module that drivers only
# import counts as run through them. Told apart by who names or imports it, never by a list of names.
cat > "$T/unrun.py" <<'PY'
import glob, os, re, sys
root = sys.argv[1]; base = os.path.join(root, "tests/min/fixtures")
def lines(p):  # logical lines: comments left out, shell continuations joined
    text = open(p, encoding="utf-8", errors="replace").read()
    if p.endswith(".sh"): text = text.replace("\\\n", " ")
    ls = [l for l in text.split("\n") if not l.lstrip().startswith(("#", "//", "/*", "* "))]
    if p.endswith((".sh", ".yml")):  # naming a file is not running it: a comment, a message, a search, an existence test, a path filter
        ls = [re.sub(r"""(^|\s)#[^'"]*$""", "", l) for l in ls]
        ls = [re.sub(r'''(&&|\|\||;|^)\s*(ok|bad|echo|printf) "[^"$]*"''', r"\1", l) for l in ls]
        ls = [re.sub(r"\[ !?-[a-z] [^]]*\]", "", l) for l in ls if not re.match(r"\s*(echo |printf |grep |- ['\"]?[\w./*-]+['\"]?\s*$)", l)]
    return ls
# A driver: a fixture script that imports the home guard, or a shell or Python script. context/, e2e/repo/, fn-steps-smoke/ and stacks/ are sample repositories.
drivers = []
for at, dirs, names in os.walk(base):
    dirs[:] = [d for d in dirs if d != "node_modules"]
    for n in names:
        rel = os.path.relpath(os.path.join(at, n), base)
        if not n.endswith((".ts", ".js", ".mjs", ".cjs", ".py", ".sh")): continue
        if rel.startswith(("context/", "e2e/repo/", "fn-steps-smoke/", "stacks/")) and "home-guard.ts" not in open(os.path.join(base, rel), errors="replace").read(600): continue
        drivers.append(rel)
suites = {p: "\n".join(lines(p)) for p in glob.glob(os.path.join(root, "tests/min/*.sh")) + glob.glob(os.path.join(root, ".github/workflows/*.yml"))}
supplemented = {w for t in suites.values() for w in re.findall(r"_min_supplement_case ([\w-]+)", t)}  # lib.sh runs these by name
def by_suite(p, text):
    listed = set()  # the words a suite loops over, or hands to a helper that runs one driver each
    for l in text.split("\n"):
        if re.match(r"\s*(for \w+ in .*; do|_min_parts )|.*_min_supplement_case ", l): listed.update(re.findall(r"[\w.-]+", re.sub(r"[=:;]", " ", l)))
    if p.endswith("/lib.sh"): listed |= supplemented
    shapes = re.findall(r"fixtures/([\w./-]*?)(\$\{?\w+\}?|\*)([\w.-]*?\.(?:ts|js|py|sh))", text)
    skipped = set(re.findall(r'!= ([\w.-]+) \] \|\| continue', text))  # a glob loop that passes over one
    found = set()
    for d in drivers:
        sub, name = os.path.split(d)
        if re.search(r"(?:fixtures|\$\{?\w*FIX\w*\}?)/%s(?![\w.])" % re.escape(d), text): found.add(d); continue
        if sub and re.search(r"fixtures/%s(?![\w.-])" % re.escape(sub), text) and re.search(r"/%s(?![\w.])" % re.escape(name), text): found.add(d); continue  # H=".../fixtures/holes", then "$H/check.ts"
        for pre, var, post in shapes:
            if not (d.startswith(pre) and d.endswith(post)): continue
            part = d[len(pre):len(d) - len(post)]
            if "/" not in part and ((var == "*" and os.path.splitext(name)[0] not in skipped) or (var != "*" and part in listed)): found.add(d)
    return found
def by_fixture(p):  # the drivers one driver imports or starts
    text = "\n".join(lines(p)); found = set()
    for d in drivers:
        near = os.path.relpath(os.path.join(base, d), os.path.dirname(p))
        stem = near.rsplit(".", 1)[0]  # "./stem" is an import without its ending; a bare name only counts with one
        if re.search(r"""["'`](?:\./)?%s["'`]|["'`]\.{1,2}/%s["'`]""" % (re.escape(near), re.escape(stem.lstrip("./"))), text) or re.search(r"""fixtures[^\n]*(?<![\w.-])%s(?![\w.])""" % re.escape(os.path.basename(d)), text): found.add(d)
    return found
todo = [d for p, t in suites.items() for d in by_suite(p, t)]
gate = os.path.join(root, "scripts/local-ci.sh")  # its header tells a person how to set a machine up
if os.path.isfile(gate): todo += [d for d in drivers if re.search(r"bash tests/min/fixtures/%s(?![\w.])" % re.escape(d), open(gate).read())]
seen = set()
while todo:
    d = todo.pop()
    if d in seen: continue
    seen.add(d)
    todo += [e for e in by_fixture(os.path.join(base, d)) if e not in seen]
print(" ".join(sorted(set(drivers) - seen)))
PY
unrun="$(python3 -I "$T/unrun.py" "$ROOT")"; unrun_rc=$?
[ "$unrun_rc" = 0 ] && [ -z "$unrun" ] && ok "every fixture driver is run by a suite" || bad "fixture drivers that nothing runs (rc $unrun_rc): $unrun"
# Planted: one driver nothing runs, beside a copy of the real suites and fixtures.
mkdir -p "$T/unrun-tree/tests" "$T/unrun-tree/scripts" "$T/unrun-tree/.github"
cp -R "$ROOT/tests/min" "$T/unrun-tree/tests/min"; cp -R "$ROOT/.github/workflows" "$T/unrun-tree/.github/workflows"; cp "$ROOT/scripts/local-ci.sh" "$T/unrun-tree/scripts/"
stray=zz-planted-stray.ts # named through a variable: written out here, this suite would count as running it
printf 'import "./home-guard.ts";\n' > "$T/unrun-tree/tests/min/fixtures/$stray"
printf 'true # see tests/min/fixtures/%s\n[ 1 = 1 ] && echo "tests/min/fixtures/%s"\n' "$stray" "$stray" >> "$T/unrun-tree/tests/min/estate.sh" # named, never run
found="$(python3 -I "$T/unrun.py" "$T/unrun-tree")"
[ "$found" = "$stray" ] && ok "a driver nothing runs is named" || bad "planted stray driver: named '$found'"

finish
