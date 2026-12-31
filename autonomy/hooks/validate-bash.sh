#!/usr/bin/env bash
# Loki Mode PreToolUse Hook - Bash Command Validation
# Blocks dangerous commands, logs all executions

set -uo pipefail

# GUARD-CONFIG (#827, fleet lane 3): `bash -p validate-bash.sh --config FILE --sha256 HEX`. Loki writes FILE before the session starts
# (runner/host_guard.ts hostGuardConfig: mode 600, outside the repository) and fixes its path and digest in the hook's command line, with
# an absolute bash in -p mode (no BASH_ENV, no function imported from the environment). With a config, the guard switch, the workspace,
# the scratch and run temp directories, the permission policy, the stage, HOME, TMPDIR, PATH, the supervised-build switches and the python3,
# node and git binaries come from FILE only: the environment's values are ignored, so a changed session environment cannot turn the guard
# off or swap an interpreter. FILE also lists the credential stores (deny_read) the credential rule below refuses. FILE is read once into
# memory and its digest checked against HEX, so a rewritten FILE is refused. A config that is missing, a link, not this user's, not mode
# 600, without its version line or with another digest denies every command. Without --config the script reads its environment and PATH
# as before (other callers).
_VB_CONFIG="" _VB_SHA=""
[ "${1:-}" = "--config" ] && _VB_CONFIG="${2:-}"
[ "${3:-}" = "--sha256" ] && _VB_SHA="${4:-}"
_VB_PY="" _VB_NODE="" _VB_GIT="" _VB_DENY_READ="" _VB_HOME="${HOME:-}"
_vb_config_refuse() {
    printf '%s' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"LOKI_HOST_GUARD: the guard configuration file is missing, changed, not a private file of this user, or unreadable, so the Bash command was denied."}}'
    exit 2
}
if [ "${1:-}" = "--config" ]; then
    { [ -n "$_VB_CONFIG" ] && [ -n "$_VB_SHA" ] && [ -f "$_VB_CONFIG" ] && [ ! -L "$_VB_CONFIG" ] && [ -O "$_VB_CONFIG" ] && [ -r "$_VB_CONFIG" ]; } || _vb_config_refuse
    _vb_mode=$(/usr/bin/env -i /bin/ls -ln "$_VB_CONFIG" 2>/dev/null) || _vb_config_refuse # env -i: no PERL5OPT, LD_PRELOAD or DYLD_* reaches the check tools
    case "$_vb_mode" in "-rw------- "*|"-rw-------@"*|"-rw-------."*) ;; *) _vb_config_refuse ;; esac
    _vb_body=$(< "$_VB_CONFIG") || _vb_config_refuse # read once: the digest and the parse see the same bytes (trailing newlines dropped on both sides)
    if [ -x /usr/bin/sha256sum ]; then _vb_got=$(printf '%s' "$_vb_body" | /usr/bin/env -i /usr/bin/sha256sum)
    elif [ -x /usr/bin/shasum ]; then _vb_got=$(printf '%s' "$_vb_body" | /usr/bin/env -i /usr/bin/shasum -a 256)
    else _vb_config_refuse; fi
    [ "${_vb_got%% *}" = "$_VB_SHA" ] || _vb_config_refuse
    unset LOKI_HOST_GUARD LOKI_TARGET_DIR LOKI_SCRATCH LOKI_RUN_TMP LOKI_PERMISSION_POLICY LOKI_E10_STAGE LOKI_SUPERVISED_BUILD LOKI_BUILD_PROFILE
    _vb_version=""
    while IFS= read -r _vb_line || [ -n "$_vb_line" ]; do
        _vb_key="${_vb_line%%=*}"
        [ "$_vb_key" = "$_vb_line" ] && continue
        _vb_val="${_vb_line#*=}"
        case "$_vb_key" in
            version) _vb_version="$_vb_val" ;;
            host_guard) export LOKI_HOST_GUARD="$_vb_val" ;;
            target_dir) [ -n "$_vb_val" ] && export LOKI_TARGET_DIR="$_vb_val" ;;
            scratch) [ -n "$_vb_val" ] && export LOKI_SCRATCH="$_vb_val" ;;
            run_tmp) [ -n "$_vb_val" ] && export LOKI_RUN_TMP="$_vb_val" ;;
            permission_policy) export LOKI_PERMISSION_POLICY="$_vb_val" ;;
            stage) [ -n "$_vb_val" ] && export LOKI_E10_STAGE="$_vb_val" ;;
            home) _VB_HOME="$_vb_val"; export HOME="$_vb_val" ;;
            tmpdir) if [ -n "$_vb_val" ]; then export TMPDIR="$_vb_val"; else unset TMPDIR; fi ;;
            supervised_build) [ -n "$_vb_val" ] && export LOKI_SUPERVISED_BUILD="$_vb_val" ;;
            build_profile) [ -n "$_vb_val" ] && export LOKI_BUILD_PROFILE="$_vb_val" ;;
            path) export PATH="$_vb_val" ;;
            python3) _VB_PY="$_vb_val" ;;
            node) _VB_NODE="$_vb_val" ;;
            git) _VB_GIT="$_vb_val" ;;
            deny_read) _VB_DENY_READ="${_VB_DENY_READ}${_vb_val}
" ;;
        esac
    done <<< "$_vb_body"
    [ "$_vb_version" = "1" ] || _vb_config_refuse
    case "$_VB_PY" in /*) ;; *) _VB_PY="" ;; esac
    case "$_VB_NODE" in /*) ;; *) _VB_NODE="" ;; esac
    case "$_VB_GIT" in /*) ;; *) _VB_GIT="" ;; esac
else
    _VB_PY=$(command -v python3 2>/dev/null || true)
    _VB_NODE=$(command -v node 2>/dev/null || true)
    _VB_GIT=$(command -v git 2>/dev/null || true)
fi
# Every python3, node and git call below goes through these, so it runs the binary chosen above. With a config, python3 runs isolated (-I:
# no PYTHONPATH, no user site, not the script's folder), node without NODE_OPTIONS and git without GIT_DIR, GIT_WORK_TREE or extra config.
_VB_PYFLAG=""
[ -n "$_VB_CONFIG" ] && _VB_PYFLAG="-I"
python3() { if [ -n "$_VB_PY" ]; then "$_VB_PY" ${_VB_PYFLAG:+"$_VB_PYFLAG"} "$@"; else return 127; fi; }
node() { if [ -n "$_VB_NODE" ]; then ( [ -n "$_VB_CONFIG" ] && unset NODE_OPTIONS NODE_PATH; exec "$_VB_NODE" "$@" ); else return 127; fi; }
git() { if [ -n "$_VB_GIT" ]; then ( [ -n "$_VB_CONFIG" ] && unset GIT_DIR GIT_WORK_TREE GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT; exec "$_VB_GIT" "$@" ); else return 127; fi; }
_vb_have_py() { [ -n "$_VB_PY" ] && [ -x "$_VB_PY" ]; }

INPUT=$(cat)

deny() {
    local reason="${1:-Blocked by Loki command policy}"
    if _vb_have_py; then
        printf '%s' "$reason" | python3 -c '
import json, sys
print(json.dumps({"hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "deny",
    "permissionDecisionReason": sys.stdin.read(),
}}))
'
    else
        printf '%s' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Blocked by Loki command policy"}}'
    fi
    exit 2
}

HOST_GUARD=false
case "${LOKI_HOST_GUARD:-0}" in
    1|true|yes|on) HOST_GUARD=true ;;
esac

# P12-26d: when the resolved policy is compiled (explicit compiled, or unset with an
# operator claude_permissions policy present) the compiled allow/deny list
# and permission mode decide. An explicit hook "allow" skips the permission
# prompt for every command that passes the blocklist, which would widen the
# compiled policy, so the hook never emits one and fails closed on bad input.
COMPILED_POLICY=false
case "${LOKI_PERMISSION_POLICY:-}" in
    legacy) ;;
    "")
        _vb_helper="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd)/src/policies/claude_permissions.js"
        if [ -n "$_VB_NODE" ] && [ -f "$_vb_helper" ] \
            && [ "$(node "$_vb_helper" --has-operator-policy 2>/dev/null)" = "1" ]; then
            COMPILED_POLICY=true
        fi
        ;;
    *) COMPILED_POLICY=true ;;
esac

if ! _vb_have_py; then
    "$HOST_GUARD" && deny "LOKI_HOST_GUARD: python3 is unavailable, so the Bash command cannot be inspected safely."
    "$COMPILED_POLICY" && deny "LOKI_PERMISSION_POLICY=compiled: python3 is unavailable, so the Bash command cannot be inspected safely."
    printf '%s' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}'
    exit 0
fi

if ! COMMAND=$(printf '%s' "$INPUT" | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
    command = (data.get("tool_input") or {}).get("command")
except Exception:
    raise SystemExit(2)
if not isinstance(command, str) or not command.strip():
    raise SystemExit(2)
# Join backslash-newline continuations as bash does (an odd run of backslashes
# before the newline), so every later split and pattern match sees one command.
import re
command = re.sub(r"(?<!\\)((?:\\\\)*)\\\r?\n", r"\1", command)
sys.stdout.write(command)
'); then
    "$HOST_GUARD" && deny "LOKI_HOST_GUARD: malformed or missing Bash command input was denied."
    "$COMPILED_POLICY" && deny "LOKI_PERMISSION_POLICY=compiled: malformed or missing Bash command input was denied."
    printf '%s' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}'
    exit 0
fi

CWD=$(printf '%s' "$INPUT" | python3 -c '
import json, sys
try:
    cwd = json.load(sys.stdin).get("cwd", "")
except Exception:
    cwd = ""
sys.stdout.write(cwd if isinstance(cwd, str) else "")
' 2>/dev/null || true)

if "$HOST_GUARD"; then
    GUARD_ROOT="${LOKI_TARGET_DIR:-$PWD}"
    # The cwd must be inside the workspace or inside the session's own scratch directory ($LOKI_SCRATCH, used only when
    # it is absolute, an existing directory, not /, not the home directory and not the workspace or an ancestor of it).
    # RECOVERY: a call whose cwd is outside both may begin with `cd <absolute path>` into one of them; the rest of the
    # command goes through every rule below. Anything else is refused with the way back.
    GUARD_CWD_VERDICT=$(_LOKI_GUARD_CWD="$CWD" _LOKI_GUARD_ROOT="$GUARD_ROOT" _LOKI_GUARD_SCRATCH="${LOKI_SCRATCH:-}" _LOKI_GUARD_COMMAND="$COMMAND" python3 -c '
import os, re

root = os.path.realpath(os.environ["_LOKI_GUARD_ROOT"])


def inside(p, base):
    return p == base or p.startswith(base + os.sep)


roots = [root]
scratch = os.environ.get("_LOKI_GUARD_SCRATCH", "")
if scratch and os.path.isabs(scratch) and os.path.isdir(scratch):
    real = os.path.realpath(scratch)
    home = os.path.expanduser("~")
    home = os.path.realpath(home) if home and home != "~" else None
    if real != os.sep and real != home and not inside(root, real):
        roots.append(real)
cwd = os.environ.get("_LOKI_GUARD_CWD", "")
if cwd and any(inside(os.path.realpath(cwd), r) for r in roots):
    print("ok")
    raise SystemExit(0)
recovery = re.compile(r"^[ \t\n]*cd[ \t]+(?:--[ \t]+)?(?:\"([^\"$`\\\n]+)\"|\x27([^\x27\n]+)\x27|([^\s;&|()<>$`\\\x27\"*?[\]~{}]+))[ \t]*(?:&&|;|\n|\Z)")
m = recovery.match(os.environ.get("_LOKI_GUARD_COMMAND", "")) if cwd else None
target = (m.group(1) or m.group(2) or m.group(3)) if m else ""
if target and os.path.isabs(target) and os.path.isdir(target):
    real = os.path.realpath(target)
    if any(inside(real, r) for r in roots):
        print("ok")
        raise SystemExit(0)
print("LOKI_HOST_GUARD: Bash command cwd is outside the assigned workspace. Run `cd " + root + "` first.")
' 2>/dev/null || true)
    if [ "$GUARD_CWD_VERDICT" != "ok" ]; then
        deny "${GUARD_CWD_VERDICT:-LOKI_HOST_GUARD: Bash command cwd is outside the assigned workspace.}"
    fi
fi
CWD="${CWD:-${LOKI_TARGET_DIR:-$PWD}}"

# Hosted builds run on a shared host. This guard prevents recognizable direct
# command mistakes involving host containers, processes, and listening ports.
# It is not process isolation: an allowed package script or interpreter can
# perform the same operations internally. Production builds still require a
# separate container or microVM with no host Docker socket, restricted
# credentials, and network policy. This parser only inspects text.
if "$HOST_GUARD"; then
    # The Python runs from a function, not a heredoc inside $( ): bash 3.2 (/bin/bash on macOS) scans a $( )
    # body for its closing paren without reading the heredoc, so a quote in the Python broke the whole file.
    _host_guard_classify() {
        python3 - <<'PY'
import base64
import fnmatch
import json
import os
import re
import shlex

command = os.environ.get("_LOKI_GUARD_COMMAND", "")
blocked = {
    "docker": "host Docker access",
    "docker-compose": "host Docker access",
    "kill": "host process control",
    "killall": "host process control",
    "pkill": "host process control",
    "sudo": "host privilege escalation",
    "doas": "host privilege escalation",
    "launchctl": "host service control",
    "service": "host service control",
    "systemctl": "host service control",
    "security": "the macOS Keychain (where the Claude login and other credentials live)",
    "secret-tool": "the system keyring",
}
wrappers = {"arch", "builtin", "busybox", "caffeinate", "chroot", "chrt", "command", "coproc", "dbus-run-session", "env", "exec", "fakeroot", "flock",
            "gnice", "gnohup", "gosu", "gstdbuf", "gtimeout", "ionice", "ltrace", "nice", "nohup", "nsenter", "numactl", "parallel", "pkexec", "prlimit",
            "runuser", "script", "setarch", "setsid", "stdbuf", "strace", "su", "su-exec", "systemd-run", "taskset", "time", "timeout", "toybox",
            "unbuffer", "unshare", "watch", "xcrun"}
wrapper_value_options = {
    "env": {"-u", "--unset", "-C", "--chdir"},
    "exec": {"-a"},
    "time": {"-f", "--format", "-o", "--output"},
    "timeout": {"-k", "--kill-after", "-s", "--signal"},
    "nice": {"-n", "--adjustment"},
    "ionice": {"-c", "--class", "-n", "--classdata", "-p", "--pid", "-P", "--pgid", "-u", "--uid"},
    "stdbuf": {"-i", "--input", "-o", "--output", "-e", "--error"},
    "strace": {"-a", "-b", "-e", "-E", "-I", "-o", "--output", "-O", "-p", "-P", "-s", "-S", "-u", "-U", "-X"},
    "ltrace": {"-e", "-o", "-p", "-s", "-u"},
    "chroot": {"--userspec", "--groups"},
    "flock": {"-w", "--timeout", "-E", "--conflict-exit-code"},
    "watch": {"-n", "--interval"},
    "caffeinate": {"-t", "-w"},
    "nsenter": {"-t", "--target"},
    "numactl": {"-N", "-m", "-C", "-p"},
    "parallel": {"-j", "--jobs", "-a", "-I"},
    "runuser": {"-u", "-g", "-G"},
    "systemd-run": {"-p", "-u"},
    "xcrun": {"--sdk", "--toolchain"},
}
wrapper_value_options.update(gtimeout=wrapper_value_options["timeout"], gnice=wrapper_value_options["nice"], gstdbuf=wrapper_value_options["stdbuf"])
# words a wrapper takes before the command it runs (timeout DURATION, chroot NEWROOT, flock FILE, gosu USER)
wrapper_leading_words = {"timeout": 1, "gtimeout": 1, "chroot": 1, "flock": 1, "gosu": 1, "su-exec": 1, "su": 1, "script": 1, "taskset": 1, "chrt": 1, "setarch": 1}
command_text_wrappers = {"flock", "runuser", "script", "su"}  # their -c takes a command line
xargs_value_options = {"-a", "-d", "-E", "-I", "-J", "-L", "-n", "-P", "-R", "-s", "-S", "--arg-file", "--delimiter", "--eof", "--max-args",
                       "--max-chars", "--max-lines", "--max-procs", "--process-slot-var"}
shells = {"ash", "bash", "dash", "fish", "ksh", "mksh", "sh", "zsh"}
assignment = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?(\+?)=(.*)$", re.S)
redirect_word = re.compile(r"^[0-9]*(?:<>|>>?|<)$|^<<<$")
# STASH-GUARD: an engine session (LOKI_E10_STAGE is set only by engine10/session.ts) never runs `git stash`. A session
# stopped between the stash and the pop left its whole change in the stash and the run delivered nothing.
STASH_REASON = "__git_stash__"
stash_guard = bool(os.environ.get("LOKI_E10_STAGE"))
shell_keywords = {"{", "!", "then", "do", "else", "elif", "if", "while", "until"}
git_value_options = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env", "--attr-source"}
# A command that cannot be read gets the answer the guard already gives for text it cannot tokenize: it is refused.
UNPARSED = "command text could not be parsed safely"
UNREADABLE_NAME = "a command whose name is built at run time and cannot be read"
UNREADABLE_PIPE = "a script piped into a shell that cannot be read"
certain = set(blocked.values()) | {STASH_REASON, UNPARSED, "host port listener"}


def git_stash(args):
    pos = 0
    while pos < len(args) and args[pos].startswith("-"):
        pos += 2 if args[pos] in git_value_options else 1
    return pos < len(args) and args[pos] == "stash"


def basename(value):
    return value.rstrip("/").rsplit("/", 1)[-1]


# THE READER. scan() walks a text once, as bash reads it, and returns it in a form shlex can split: a substitution ($( ), backticks, <( ), >( ))
# is one placeholder word whose text waits in RUNS; a heredoc is one placeholder word at its operator, its body in BODIES, so a body is data
# for the command that reads it and never a line of commands; comments, joined lines and 2>&1 are gone; $'..' is decoded; (( )) and [[ ]]
# are a no-op that keeps their substitutions. A text that does not close raises ValueError: it is then refused.
RUNS, BODIES, INPUTS, WRITTEN, CHECKED = [], [], set(), {}, set()
OPEN_SHELLS, LOOPED = [], []  # shells that read the stdin of the group they stand in; loop variables read as a command name
SUBST = re.compile(r"__LOKI_SUBST_([0-9]+)__")
HEREDOC = re.compile(r"^__LOKI_HEREDOC_([0-9]+)__$")
UNKNOWN = "\0"  # the output of a command that was checked on its own, or a positional parameter
UNSET = "\1"  # a value nothing in the command or the environment gives
LITERAL = "\2"  # marks a quoted or escaped separator, which separates nothing
PLAIN = re.compile(r"[A-Za-z_./,:=+@%^~*?-]+|[ \t]+")
COMMAND_START = re.compile(r"(?:^|[;&|(\n]|(?:^|[\s;&|(])(?:if|while|until|then|do|else|elif|for|time|!|\{))[ \t]*$")
CASE_WORD = re.compile(r"(?:^|[;&|(\n]|\b(?:then|do|else))[ \t]*case\s+\S+\s+in\s|[;\s]esac\b")
FD_COPY = re.compile(r"[0-9]*[<>]&(?:[0-9]+-?|-)(?=[\s;&|()<>`]|$)")
REDIRECT = re.compile(r"(&>>?|>&|>\|)|<<<|[0-9]*(?:<>|>>?|<)")
HEREDOC_OPEN = re.compile(r"[0-9]*<<(-?)[ \t]*((?:\\.|'[^'\n]*'|\"[^\"\n]*\"|[^\s;&|()<>'\"\\`])+)")
ANSI_QUOTE = re.compile(r"\$'((?:[^'\\]|\\.)*)'", re.S)
ESCAPE = re.compile(r"\\(?:x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8})|0?([0-7]{1,3})|(.))", re.S)


class NotArithmetic(Exception):
    pass


def unescape(text):
    def one(m):
        for digits, base in ((m.group(1), 16), (m.group(2), 16), (m.group(3), 16), (m.group(4), 8)):
            if digits:
                code = int(digits, base)
                return chr(code) if 0 < code < 0x110000 else ""
        return {"n": "\n", "t": "\t", "r": "\r", "\\": "\\", "'": "'", '"': '"', "a": "", "b": "", "c": "", "e": "", "f": " ", "v": " "}.get(m.group(5), m.group(0))
    return ESCAPE.sub(one, text)


def literal(text):
    return LITERAL + text if re.fullmatch(r"[;&|()<>]+", text) else text


def hold(text, is_input=False):
    RUNS.append(text)
    if is_input:
        INPUTS.add(len(RUNS) - 1)
    return "__LOKI_SUBST_%d__" % (len(RUNS) - 1)


def scan(text, i=0, close=""):
    # close: "" the whole text, ")" "`" '"' the end of that construct, "}" and '}"' a ${ } outside and inside double quotes, "))" arithmetic,
    # "]]" a test, "body" an unquoted heredoc body. Returns (the index after the end, the rewritten text).
    out, depth, pending, start, n = [], 0, [], i, len(text)
    shell = close in ("", ")", "`")
    while i < n:
        m = PLAIN.match(text, i)
        if m:
            out.append(m.group())
            i = m.end()
            continue
        c = text[i]
        if c == close[:1] and close in ("`", '"', "}", '}"'):
            return i + 1, "".join(out)
        if close == "]]" and text.startswith("]]", i) and text[i - 1].isspace():
            return i + 2, "".join(out)
        if c == ")" and close in (")", "))"):
            if depth:
                depth -= 1
            elif close == "))":
                if text[i + 1:i + 2] != ")":
                    raise NotArithmetic()
                return i + 2, "".join(out)
            elif "case" not in text[start:i] or sum(-1 if w.endswith("esac") else 1 for w in CASE_WORD.findall(text[start:i])) <= 0:
                return i + 1, "".join(out)
        elif c == "(" and close in (")", "))") and not (shell and text.startswith("((", i)):
            depth += 1
        if c == "\\":
            follow = text[i + 1:i + 2]
            if not follow and close != "body":
                raise ValueError("escape")
            if follow == "\n" or text.startswith("\\\r\n", i):
                i += 2 if follow == "\n" else 3
                continue
            out.append("'" + LITERAL + follow + "'" if shell and follow in tuple(";&|()<>") else "\\" + follow)
            i += 2
            continue
        if c == "`":
            j = scan(text, i + 1, "`")[0]
            out.append(hold(re.sub(r"\\([`$\\])", r"\1", text[i + 1:j - 1])))
            i = j
            continue
        if text.startswith("$((", i) or (shell and text.startswith("((", i) and COMMAND_START.search("".join(out[-12:]))):
            bare = c == "("
            try:
                j, inner = scan(text, i + (2 if bare else 3), "))")
                out.append((" : " if bare else "0") + " ".join(m.group() for m in SUBST.finditer(inner)) + (" " if bare else ""))
                i = j
                continue
            except NotArithmetic:
                pass
        if c == "(" and shell and text.startswith("((", i) and close == ")":
            depth += 1
        if text.startswith("$(", i) or (shell and c in "<>" and text.startswith("(", i + 1)):
            j = scan(text, i + 2, ")")[0]
            out.append(("" if c == "$" else " ") + hold(text[i + 2:j - 1], c != "$"))
            i = j
            continue
        if text.startswith("${", i):
            quoted = close in ('"', '}"', "body")
            j, inner = scan(text, i + 2, '}"' if quoted else "}")
            inner = "${" + inner.replace('"', "").replace("'", "") + "}"
            out.append(inner if quoted else '"' + inner + '"')
            i = j
            continue
        if c == "$" and (shell or close in ("}", "]]")):
            m = ANSI_QUOTE.match(text, i)
            if m:
                out.append(shlex.quote(literal(unescape(m.group(1)))))
                i = m.end()
                continue
            if text.startswith('$"', i):
                i += 1
                continue
        if c == "'" and (shell or close in ("}", "]]")):
            j = text.find("'", i + 1)
            if j < 0:
                raise ValueError("quote")
            out.append("'" + literal(text[i + 1:j]) + "'")
            i = j + 1
            continue
        if c == '"' and close != "body":
            j, inner = scan(text, i + 1, '"')
            out.append('"' + literal(inner) + '"')
            i = j
            continue
        if shell:
            fresh = i == start or text[i - 1] in " \t\n;&|()<>"
            if c == "#" and fresh:
                stops = [j for j in (text.find("\n", i), text.find("`", i) if close == "`" else -1) if j >= 0]
                i = min(stops) if stops else n
                continue
            if text.startswith("[[", i) and text[i + 2:i + 3].isspace() and COMMAND_START.search("".join(out[-12:])):
                i, inner = scan(text, i + 2, "]]")
                out.append(" : " + " ".join(m.group() for m in SUBST.finditer(inner)) + " ")
                continue
            if c in "<>&" or (fresh and c.isdigit()):
                m = FD_COPY.match(text, i)
                if m:
                    out.append(" ")
                    i = m.end()
                    continue
                m = HEREDOC_OPEN.match(text, i)  # never a here-string: "<" cannot start the delimiter
                if m:
                    word = m.group(2)
                    BODIES.append(["", bool(re.search(r"[\\'\"]", word))])
                    pending.append((re.sub(r"\\(.)|['\"]", r"\1", word), m.group(1) == "-", len(BODIES) - 1))
                    out.append(" __LOKI_HEREDOC_%d__ " % (len(BODIES) - 1))
                    i = m.end()
                    continue
                m = REDIRECT.match(text, i)
                if m:
                    if m.group() == "<" and text.startswith("<<", i):
                        raise ValueError("heredoc")
                    out.append(" " + (">" if m.group(1) else m.group()) + " ")
                    i = m.end()
                    continue
            if c == "\n" and pending:
                i += 1
                for delim, strip, number in pending:
                    begin = i
                    while i < n:
                        stop = text.find("\n", i)
                        stop = n if stop < 0 else stop + 1
                        line = text[i:stop].rstrip("\r\n")
                        if (line.lstrip("\t") if strip else line) == delim:
                            break
                        i = stop
                    BODIES[number][0] = text[begin:i]
                    stop = text.find("\n", i)
                    i = n if stop < 0 else stop + 1
                pending = []
                out.append(" ; ")
                continue
        out.append(" ; " if shell and c == "\n" else c)
        i += 1
    if close not in ("", "body"):
        raise ValueError("unclosed")
    return n, "".join(out)


def words(value):
    lexer = shlex.shlex(value, posix=True, punctuation_chars=";&|()")
    lexer.whitespace_split = True
    lexer.commenters = ""
    return list(lexer)


def segments_of(text):
    # (words, the separators before, the separators after) of every command of a text; adjacent separators are joined by a blank, so a `;`
    # that ends a line is "; ;" and never the ";;" of a case.
    rows, segment, before, after = [], [], "", ""
    for token in words(scan(text)[1]):
        if re.fullmatch(r"[;&|()]+", token):
            after = (after + " " + token).strip()
            continue
        if after:
            if segment:
                rows.append((segment, before, after))
            segment, before, after = [], after, ""
        segment.append(token)
    if segment:
        rows.append((segment, before, after))
    return rows


def is_pipe(separator):
    return re.search(r"(?<!\|)\|&?(?: ?[;(])*$", separator) is not None


def first_command(segment):
    # The command a segment runs: leading assignments, shell keywords and redirections are skipped, then every wrapper with its own options.
    index = 0
    while index < len(segment):
        token = segment[index]
        if token == "function" or redirect_word.match(token):
            index += 2
        elif assignment.match(token) or token in shell_keywords or HEREDOC.match(token) or (
                re.fullmatch(r"\{\w+\}", token) and index + 1 < len(segment) and redirect_word.match(segment[index + 1])):
            index += 1
        else:
            break
    while index < len(segment):
        name = basename(segment[index])
        if name not in wrappers:
            return name, index
        if name == "command" and index + 1 < len(segment) and re.fullmatch(r"-p?[vV]", segment[index + 1]):
            return "which", index  # it only looks the name up
        index += 1
        if name == "coproc" and "{" in segment[index:index + 2]:
            index = segment.index("{", index) + 1
        leading = wrapper_leading_words.get(name, 0)
        options_done = False
        while index < len(segment):
            token = segment[index]
            if redirect_word.match(token):
                index += 2
                continue
            if HEREDOC.match(token):
                index += 1
                continue
            if not options_done:
                if assignment.match(token):
                    index += 1
                    continue
                if token == "--":
                    options_done = True
                    index += 1
                    continue
                if name == "env" and re.match(r"-[A-Za-z0]*S|--split-string", token):
                    return "__uninspectable_wrapper__", index
                if name in command_text_wrappers and re.fullmatch(r"-[A-Za-z]*c|--command", token):
                    return "__command_text__", index + 1
                if token in wrapper_value_options.get(name, ()):
                    index += 2
                    continue
                if token.startswith("-"):
                    index += 1
                    continue
            if leading:
                leading -= 1
                index += 1
                continue
            break
        if name == "watch" and index < len(segment) and re.search(r"\s", segment[index]):
            return "__command_text__", index
    return "", index


VAR_REF = re.compile(r"\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{=?([A-Za-z_][A-Za-z0-9_]*)(?:\[[@*0-9]+\])?(?::?([-=+])([^}]*))?\}|([0-9@*#?$!-]|\{[0-9@*][^}]*\})|\{[^}]*\})")
LOOKED_UP = re.compile(r"(?:^|[\s;&|(])(?:which|command\s+-[vV]|type\s+-[pP])\s+(?:-a\s+)?([\w./+-]+)")


def output_of(number):
    # What a substitution prints, when the command itself spells it: echo, printf, a quoted base64, or the path of a program it looks up.
    # A name spelled in the command through a change nobody can read here is UNSET (refused); any other program's output is UNKNOWN.
    text = RUNS[number] if number < len(RUNS) else ""
    found = [basename(name) for name in LOOKED_UP.findall(text)]
    if found:
        return next((name for name in found if name in blocked), found[0])
    try:
        rows = segments_of(text)
    except (ValueError, RecursionError):
        return UNSET
    if not rows:
        return ""
    if all(is_pipe(before) for _, before, _ in rows[1:]):
        data = pipe_data([part for part, _, _ in rows])
        if data is not None:
            return data.strip()
    return UNSET if first_command(rows[0][0])[0] in {"echo", "printf", "base64"} else UNKNOWN


def expand(word, variables, depth=0):
    # The word with every variable and substitution replaced by its value, by UNKNOWN or by UNSET.
    def value(match):
        name = match.group(1) or match.group(2)
        if match.group(5):
            return UNKNOWN
        if not name:
            return UNSET
        text = variables.get(name, os.environ.get(name))
        if isinstance(text, list):
            text = text[0] if text else ""
        if match.group(3) == "+":
            return match.group(4) if text else ""
        if not text and match.group(3):
            text = match.group(4)
        return UNSET if text is None else text

    text = VAR_REF.sub(value, word)
    text = SUBST.sub(lambda match: output_of(int(match.group(1))), text)
    text = text[:20000]  # X=$X$X doubles
    return expand(text, variables, depth + 1) if depth < 3 and (VAR_REF.search(text) or SUBST.search(text)) else text


def assign(part, variables):
    # What a command does to the variables of the commands after it: assignments (also after export, declare, local, readonly), for and read.
    index = 0
    while index < len(part) and part[index] in shell_keywords:
        index += 1
    tokens = part[index:]
    declares = bool(tokens) and tokens[0] in {"export", "declare", "typeset", "local", "readonly"}
    if len(tokens) > 1 and tokens[0] in {"for", "select"}:
        values = [expand(word, variables) for word in tokens[3:]]
        variables[tokens[1]] = [v for word, text in zip(tokens[3:], values) for v in (text.split() if word.startswith("$") else [text])][:40] or UNKNOWN
    elif declares or all(assignment.match(token) for token in tokens):
        for match in filter(None, map(assignment.match, tokens)):
            name, item, more, raw = match.groups()
            text, held = expand(raw, variables), variables.get(name, "")
            variables[name] = " ".join(([held] if isinstance(held, str) else held) + [text]).strip() if item or more == "+" and " " in text else (
                (held if isinstance(held, str) else "") + text if more else text)
    else:
        name, at = first_command(tokens)
        if name in {"read", "mapfile", "readarray"}:
            variables.update({token: UNSET for token in tokens[at + 1:] if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", token)})


def plumbing(args):
    # The plain words of a command, its stdin (None: not redirected, False: a file that was not written here) and the file it writes.
    plain, stdin, target, pos = [], None, None, 0
    while pos < len(args):
        body = HEREDOC.match(args[pos])
        if body and int(body.group(1)) < len(BODIES):
            stdin = BODIES[int(body.group(1))][0]
        elif redirect_word.match(args[pos]):
            word = args[pos + 1] if pos + 1 < len(args) else ""
            if args[pos] == "<<<":
                stdin = word
            elif "<" in args[pos]:
                given = SUBST.fullmatch(word)
                stdin = process_input(int(given.group(1))) if given else WRITTEN.get(basename(word), False)
            elif re.match(r"1?>", args[pos]):
                target = word
            pos += 1
        else:
            plain.append(args[pos])
        pos += 1
    return plain, stdin, target


def process_input(number):
    # The text a <( ) hands its reader, or UNSET when it cannot be read.
    try:
        rows = segments_of(RUNS[number])
    except (ValueError, RecursionError, IndexError):
        return UNSET
    data = pipe_data([part for part, _, _ in rows]) if rows and all(is_pipe(before) for _, before, _ in rows[1:]) else None
    return UNSET if data is None else data


def printed(fmt, args):
    pieces, out = re.split(r"(%%|%[-+ #0-9.*]*[A-Za-z])", unescape(fmt)), []
    while True:
        for piece in pieces:
            out.append("%" if piece == "%%" else (args.pop(0) if args else "") if piece.startswith("%") and len(piece) > 1 else piece)
        if not args or not any(p.startswith("%") and p != "%%" for p in pieces):
            return "".join(out)


def pipe_data(parts):
    # The text a pipeline hands on, as written in the command: echo, printf, a heredoc or a file written here, through cat, tee or base64 -d.
    # None when it cannot be read.
    text = None
    for part in parts:
        if part is None:
            return None
        name, index = first_command(part)
        args, stdin, _ = plumbing(part[index + 1:])
        stdin = text if stdin is None else stdin
        if name == "echo":
            while args and re.fullmatch(r"-[neE]+", args[0]):
                args = args[1:]
            text = unescape(" ".join(args))
        elif name == "printf" and args and args[0] != "-v":
            args = args[1:] if args[0] == "--" else args
            text = printed(args[0], args[1:]) if args else ""
        elif name == "cat" and [a for a in args if not a.startswith("-")]:
            files = [WRITTEN.get(basename(a)) for a in args if not a.startswith("-")]
            text = None if None in files else "\n".join(files)
        elif name in {"cat", "tee"}:
            text = stdin
        elif name == "base64" and any(re.fullmatch(r"-[a-zA-Z]*[dD]|--decode", a) for a in args) and isinstance(stdin, str):
            try:
                text = base64.b64decode("".join(stdin.split()), validate=True).decode("utf-8", "replace")
            except ValueError:
                return None
        else:
            return None
        if not isinstance(text, str):
            return None
    return text.replace(LITERAL, "") if text is not None else None


def shell_arguments(args):
    # (the text after -c, the script file, whether it only checks syntax) of a shell command line
    pos, takes_text, from_stdin, checks = 0, False, False, False
    while pos < len(args) and len(args[pos]) > 1 and args[pos][0] in "-+":
        arg, pos = args[pos], pos + 1
        if arg == "--":
            break
        if arg.startswith("--"):
            pos += arg in {"--rcfile", "--init-file"}
            continue
        takes_text, from_stdin, checks = takes_text or "c" in arg, from_stdin or "s" in arg, checks or (arg[0] == "-" and "n" in arg)
        pos += arg[-1] in "oO"
    rest = args[pos:]
    if takes_text:
        return rest[0] if rest else "", None, checks
    return None, None if from_stdin or not rest or rest[0] in {"-", "/dev/stdin"} else rest[0], checks


def run_reason(text, depth, variables=None):
    # A text that is run later or from a file: a name nobody can read there is no reason to refuse. A file of another interpreter is not read.
    if re.match(r"#!(?!.*sh\b)", text):
        return ""
    reason = classify(text, depth + 1, {} if variables is None else dict(variables))
    return reason if reason in certain else ""


def classify(text, depth=0, variables=None):
    if depth > 2:
        return "command nesting exceeds the safe inspection limit"
    variables = {} if variables is None else variables
    try:
        rows = segments_of(text)
    except (ValueError, RecursionError):
        return UNPARSED
    pipeline, grouped, pattern, array, previous, group_fed = [], False, False, None, None, []
    for part, before, after in rows:
        reason = held_reason(part, depth, variables)
        if reason:
            return reason
        # NAME=( words ): the words are data until "${NAME[@]}" is a command
        if ")" in before:
            array = None
        if re.search(r"\((?: ?;)*$", before) and previous and re.fullmatch(r"[A-Za-z_]\w*\+?=", previous[-1]):
            array = previous[-1].rstrip("+=")
        previous = part
        if array:
            variables[array] = (str(variables.get(array) or "") + " " + " ".join(expand(w, variables) for w in part)).strip()
            continue
        # case PATTERN): a pattern is no command
        if re.search(r";[;&](?: ?[;(])*$", before):
            pattern = True
        elif ")" in before:
            pattern = False
        lead = next((w for w in part if w not in shell_keywords), "")
        if lead == "case" or (pattern and lead != "esac"):
            pattern = True
            continue
        pattern = False
        if is_pipe(before):
            pipeline = ([None] if ")" in before and not grouped else pipeline) + [part]
        else:
            pipeline, grouped = [part], "(" in before
        if ")" in before or part[0] in {"}", "done", "fi"}:
            group_fed = []
            given = plumbing(part)[1]
            if OPEN_SHELLS and isinstance(given, str):  # { bash; } <<EOF
                pipeline = [["cat", "<<<", given], ["sh"]]
                part = pipeline[1]
        if is_pipe(before) and (part[0] in shell_keywords or before.endswith("(")):
            group_fed = pipeline[:-1]
        reason = segment_reason(part, depth, variables, pipeline[:-1] or group_fed)
        if reason:
            return reason
        assign(part, variables)
        name, index = first_command(part)
        if name in {"cat", "echo", "printf", "tee"}:
            args, _, target = plumbing(part[index + 1:])
            target = target or (next((a for a in args if not a.startswith("-")), None) if name == "tee" else None)
            data = pipe_data(pipeline) if target else None
            if data is not None:
                WRITTEN[basename(target)] = (WRITTEN.get(basename(target), "") + "\n" + data) if ">>" in part else data
    return ""


def held_reason(part, depth, variables):
    # The commands inside a segment's substitutions, and inside those of an unquoted heredoc body it reads.
    texts = list(part)
    for token in part:
        body = HEREDOC.match(token)
        if body and int(body.group(1)) < len(BODIES) and not BODIES[int(body.group(1))][1]:
            try:
                texts.append(scan(BODIES[int(body.group(1))][0], 0, "body")[1])
            except (ValueError, RecursionError):
                return UNPARSED
    for number in [int(m.group(1)) for text in texts for m in SUBST.finditer(text)]:
        if number in CHECKED or number >= len(RUNS):
            continue
        CHECKED.add(number)
        reason = classify(RUNS[number], depth, dict(variables))
        if reason:
            return reason
    return ""


def segment_reason(part, depth, variables, fed):
    # One command (its words, with the pipeline that feeds it) read through its wrappers; a refusal reason or "".
    for _ in range(8):
        name, index = first_command(part)
        if name == "__uninspectable_wrapper__":
            return "command wrapper cannot be inspected safely"
        if name == "__command_text__":
            return classify(part[index], depth + 1, variables) if index < len(part) else ""
        word = part[index] if index < len(part) else ""
        braces = re.fullmatch(r"\{([^{}\s]*,[^{}\s]*)\}", word)
        if braces:
            part = part[:index] + braces.group(1).split(",") + part[index + 1:]
            continue
        if not VAR_REF.search(word) and not SUBST.search(word):
            break
        for m in VAR_REF.finditer(word):
            loop = variables.get(m.group(1) or m.group(2))
            if isinstance(loop, list):  # a for loop: every value is read, up to a bound for nested ones
                LOOPED.append(name)
                if len(LOOPED) > 2000:
                    return UNREADABLE_NAME
                return next(filter(None, (segment_reason(part, depth, {**variables, (m.group(1) or m.group(2)): v}, fed) for v in loop)), "")
        text = expand(word, variables)
        program = basename((text.split() or [""])[0])
        if UNSET in program:
            return UNREADABLE_NAME
        if UNKNOWN in program:
            return ""
        part = part[:index] + text.split() + part[index + 1:]
    else:
        return UNREADABLE_NAME
    args, stdin, _ = plumbing(part[index + 1:])
    if name == "kill" and args[:1] == ["-0"]:
        return ""  # it asks whether a process lives and sends nothing
    if name in blocked:
        return blocked[name]
    if args and re.search(r"[*?\[]", name) and len(re.findall(r"[a-z]", name)) > 1:
        for target in blocked:
            if fnmatch.fnmatchcase(target, name):
                return blocked[target]
    if stash_guard and name == "git" and git_stash(args):
        return STASH_REASON
    if name in WRITTEN:
        return run_reason(WRITTEN[name], depth)

    if name in shells or name in {"source", ".", "at", "batch", "ssh"}:
        script, path, checks = shell_arguments(args) if name in shells else (None, args[0] if args and name in {"source", "."} else None, False)
        if checks:
            return ""
        if script is not None:
            return classify(script, depth + 1, variables)
        given = SUBST.fullmatch(path or "")
        if given and int(given.group(1)) in INPUTS:
            script = process_input(int(given.group(1)))
            if script == UNSET:
                return UNREADABLE_PIPE if name in shells or re.search(r"\b(?:echo|printf|base64|curl|wget)\b", RUNS[int(given.group(1))]) else ""
            return classify(script, depth + 1, variables)
        if path and path != "/dev/stdin":
            return run_reason(WRITTEN[basename(path)], depth) if basename(path) in WRITTEN else ""
        if stdin is None and fed:
            stdin = pipe_data(fed)
            if stdin is None:
                return UNREADABLE_PIPE if name in shells else ""
        if isinstance(stdin, str):
            return classify(stdin, depth + 1, variables) if name in shells else run_reason(stdin, depth, variables)
        if name in shells and stdin is None:
            OPEN_SHELLS.append(name)
        return ""

    if name == "eval":
        return classify(" ".join(args), depth + 1, variables)
    if name == "trap" and args:
        return run_reason(args[0], depth, variables)
    if name == "alias":
        return next(filter(None, (run_reason(arg.partition("=")[2], depth, variables) for arg in args)), "")

    if name == "xargs":
        pos, replace = 0, None
        while pos < len(args) and args[pos].startswith("-"):
            replace = args[pos + 1] if args[pos] in {"-I", "-J"} and pos + 1 < len(args) else args[pos][2:] if args[pos].startswith("-I") else replace
            pos += 2 if args[pos] in xargs_value_options else 1
        run = args[pos:]
        nested = segment_reason(run, depth, variables, []) if run else ""
        if nested or not run:
            return nested
        target, at = first_command(run)
        script = shell_arguments(run[at + 1:])[0] if target in shells else run[at] if at < len(run) else None
        if script is not None and (script == "" or script.split()[:1] == [replace]):  # the lines xargs reads are the commands
            text = stdin if isinstance(stdin, str) else pipe_data(fed) if fed else None
            return "" if text is None else classify(text, depth + 1, variables)
        return ""

    if name == "find":
        for pos, arg in enumerate(args[:-1]):
            if arg in {"-exec", "-execdir", "-ok", "-okdir"}:
                nested = segment_reason(args[pos + 1:], depth, variables, [])
                if nested:
                    return nested

    runner = args if name in {"bunx", "npx"} else args[1:] if name in {"bun", "npm", "pnpm", "yarn"} and args and args[0] in {"dlx", "exec", "x"} else []
    target = basename(next((arg for pos, arg in enumerate(runner) if not arg.startswith("-") and (pos == 0 or runner[pos - 1] not in {"-p", "--package"})), ""))
    if target in blocked:
        return blocked[target]

    if name == "brew" and args and args[0] == "services":
        return "host service control"
    if name in {"nc", "ncat", "netcat"} and any(re.match(r"-[A-Za-z]*l", arg) for arg in args):
        return "host port listener"
    if name == "socat" and any("LISTEN:" in arg.upper() for arg in args):
        return "host port listener"
    return ""


def port_reason():
    port_assignment = re.search(
        r"(?<![A-Za-z0-9_])(?:PORT|HOST_PORT|LISTEN_PORT)\s*=\s*['\"]?([0-9]+)",
        command,
    )
    if port_assignment and int(port_assignment.group(1)) != 0:
        return "explicit host port claim"

    port_flag = re.search(
        r"(?:^|\s)(?:--port|--publish)(?:=|\s+)([0-9]+)",
        command,
    )
    if port_flag and int(port_flag.group(1)) != 0:
        return "explicit host port claim"

    http_server = re.search(r"\bhttp\.server\s+([0-9]+)", command)
    if http_server and int(http_server.group(1)) != 0:
        return "host port listener"
    return ""


def as_sent():
    # The command as the tool sent it: in a quoted heredoc body a backslash before a newline is text, so the joined copy ends it elsewhere.
    try:
        raw = (json.loads(os.environ.get("_LOKI_GUARD_INPUT", "")).get("tool_input") or {}).get("command")
    except Exception:
        return command
    return raw.replace("\0", "") if isinstance(raw, str) else command  # bash drops NUL bytes from $COMMAND; so does this copy


def credential_hit(text):
    # GUARD-CONFIG credential rule: a command that names a credential store from the config's deny_read list (the receipt signing key folder,
    # the Hub token files, ~/.ssh, ~/.aws and the rest of credential_env.ts HOME_CREDENTIAL_STORES) is refused, whatever program reads it
    # (cat, cp, base64, tar, an interpreter). Quotes and backslashes are dropped and ~, $HOME and ${HOME} read as the home folder first.
    # Text only: a glob that spells the path differently (~/.ss?/id_rsa) or a path built at run time is not seen; the OS sandbox tier is the boundary.
    paths = [p.rstrip("/") for p in os.environ.get("_LOKI_GUARD_DENY_READ", "").split("\n") if p.startswith("/") and p.rstrip("/")]
    if not paths:
        return None
    s = re.sub(r"[\"'\\]", "", text)
    home = os.environ.get("_LOKI_GUARD_HOME", "")
    if home.startswith("/"):
        s = re.sub(r"\$\{HOME\}|\$HOME(?![A-Za-z0-9_])", lambda m: home, s)
        s = re.sub(r"(?:^|(?<=[\s;&|()<>=:`]))~(?=/|$|[\s;&|()<>`])", lambda m: home, s)
    for p in paths:
        if re.search(re.escape(p) + r"(?=$|[/\s;&|()<>`*?\[])", s):
            return p
    return None


credential = credential_hit(command)
reason = None if credential else classify(as_sent()) or port_reason()
if credential:
    print("LOKI_HOST_GUARD: refusing a command that names " + credential + ": a Loki session never reads the receipt signing key, the Hub token or the user's credential stores.")
elif reason == STASH_REASON:
    print("LOKI_STASH_GUARD: git stash is refused in a Loki session: a session that is stopped between the stash and the pop leaves its whole change outside the work tree, and the run then delivers nothing. To see the code without your change use git diff, git show HEAD:<file>, or a temporary copy of the file under $TMPDIR.")
elif reason == "host process control":
    print("LOKI_HOST_GUARD: refusing host process control. Nothing in this command ran. Run its other steps again without the kill.")
elif reason:
    print("LOKI_HOST_GUARD: refusing " + reason + ". Use the platform sandbox and lifecycle APIs instead.")
PY
    }
    HOST_GUARD_REASON=$(_LOKI_GUARD_COMMAND="$COMMAND" _LOKI_GUARD_INPUT="$INPUT" _LOKI_GUARD_DENY_READ="$_VB_DENY_READ" _LOKI_GUARD_HOME="$_VB_HOME" _host_guard_classify)
    if [ -n "$HOST_GUARD_REASON" ]; then
        deny "$HOST_GUARD_REASON"
    fi
fi

# The supervised simple-web worker prepares dependencies and owns preview,
# browser, proof, and process lifecycle. Model-launched installs, watchers, dev
# servers, and Git loops only add latency or escape the bounded execution plan.
# Enforce that contract at the command boundary so it applies to every model,
# not only to models that follow the prompt perfectly.
if [ "${LOKI_SUPERVISED_BUILD:-0}" = "1" ] \
   && [ "${LOKI_BUILD_PROFILE:-}" = "simple-web" ]; then
    SIMPLE_WEB_GUARD_REASON=$(_LOKI_SIMPLE_COMMAND="$COMMAND" \
        _LOKI_SIMPLE_CWD="$CWD" python3 - <<'PY'
import json
import os
import re

command = os.environ.get("_LOKI_SIMPLE_COMMAND", "")
cwd = os.environ.get("_LOKI_SIMPLE_CWD", "")

rules = (
    (
        re.compile(r"(?:^|[;&|()]|&&|\|\|)\s*(?:env\s+[^;&|()]*\s+)?(?:npm|pnpm|yarn|bun)\s+(?:i|install|add|update|upgrade)\b", re.I),
        "dependency changes are owned by the prepared scaffold",
    ),
    (
        re.compile(r"(?:^|[;&|()]|&&|\|\|)\s*(?:npm\s+run\s+dev|pnpm\s+(?:run\s+)?dev|yarn\s+dev|bun\s+run\s+dev|next\s+dev|vite(?:\s|$))", re.I),
        "development servers are owned by the preview harness",
    ),
    (
        re.compile(r"(?:^|[;&|()]|&&|\|\|)\s*git(?:\s|$)", re.I),
        "Git operations are outside the hosted simple-web implementation step",
    ),
    (
        re.compile(r"(?:^|\s)--watch(?:All)?(?:=\S+)?(?:\s|$)", re.I),
        "watch-mode tests do not terminate",
    ),
)

for pattern, reason in rules:
    if pattern.search(command):
        print(reason)
        raise SystemExit(0)

# `npm test` can hide a watcher in package.json. Inspect only the assigned
# workspace manifest and direct the model to a one-shot script when available.
if re.search(r"(?:^|[;&|()]|&&|\|\|)\s*npm\s+(?:run\s+)?test(?:\s|$)", command, re.I):
    try:
        with open(os.path.join(cwd, "package.json"), encoding="utf-8") as handle:
            script = str((json.load(handle).get("scripts") or {}).get("test") or "")
    except (OSError, ValueError, TypeError):
        script = ""
    if re.search(r"(?:^|\s)--watch(?:All)?(?:=\S+)?(?:\s|$)", script, re.I):
        print("the package test script starts a watcher; use test:ci or a one-shot runner")
        raise SystemExit(0)

print("")
PY
    )
    if [ -n "$SIMPLE_WEB_GUARD_REASON" ]; then
        deny "LOKI_SIMPLE_WEB_GUARD: ${SIMPLE_WEB_GUARD_REASON}."
    fi
fi

# Dangerous command patterns (matched anywhere in the command string)
# Safe paths like /tmp/ and relative paths (./) are excluded below
# NOTE: This is defense-in-depth, not a security boundary. Motivated attackers
# can bypass with advanced techniques (heredocs, printf, arbitrary string building).
# This hook catches common mistakes and simple bypass attempts.
BLOCKED_PATTERNS=(
    "rm -rf /"
    "rm -rf ~"
    "rm -rf \\\$HOME"
    "> /dev/sd"
    "mkfs[. ]"
    "dd if=/dev/zero"
    "chmod -R 777 /"
    "eval.*base64"
    "base64.*\|.*sh"
    "base64.*\|.*bash"
    "\$\(base64"
    "eval.*\\\$\("
    "curl.*\|.*sh"
    "wget.*\|.*sh"
    "curl.*\|.*bash"
    "wget.*\|.*bash"
    # Config self-protection: prevent agents from corrupting internal state
    "rm -rf \.loki"
    "rm -rf \./\.loki"
    "rm .*\.loki/council/"
    "rm .*\.loki/config\.yaml"
    "rm .*\.loki/logs/bash-audit"
    "rm .*\.loki/session\.lock"
    "> \.loki/council/"
    "> \.loki/config\.yaml"
    # Policy self-protection (approving a decision, changing .loki/policy or .loki/policies.*) is _policy_guard below.
    # Fork bomb patterns
    ":\(\)\{.*\|.*&"
    ":\(\) *\{.*\|.*&"
)

# Safe path patterns that override blocked pattern matches. They are matched
# per SEGMENT (the command split on ; & | newline CR), never against the whole
# string: an unanchored or per-line match let `rm -rf /tmp/x; rm -rf /` and
# `rm -rf /tmp/x<newline>rm -rf /` ride the override. Only the segment that hit
# a blocked pattern must be safe; an optional trailing /dev/null redirection is
# allowed, and `*` and `$$` in /tmp names. A `..` anywhere in the segment is
# never safe.
_SAFE_REDIR='([[:space:]]+[0-9]*>>?[[:space:]]*/dev/null)*[[:space:]]*'
_SAFE_ENV='([ABCDEFGHIJKLMNOPQRSTUVWXYZ_][ABCDEFGHIJKLMNOPQRSTUVWXYZ0-9_]*=[abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0-9._/:-]*[[:space:]]+)*'
# A dot-leading path component with a glob char (`/tmp/.*` expands to `/tmp/..`).
_DOT_GLOB='/\.[^/[:space:]]*[*?[]'
SAFE_PATTERNS=(
    '^[[:space:]]*'"$_SAFE_ENV"'rm -rf (/tmp/([abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0-9._/*-]|\$\$)+[[:space:]]*)+'"$_SAFE_REDIR"'$'
    '^[[:space:]]*'"$_SAFE_ENV"'rm -rf \.loki/queue/dead-letter[abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0-9._/-]*'"$_SAFE_REDIR"'$'
)

# Env names that change what the allowed command executes or loads; a prefix
# naming one never rides the safe-path override.
_env_prefix_is_risky() {
    local rest="$1" name
    while [[ "$rest" =~ ^[[:space:]]*([abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_][abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0-9_]*)=[^[:space:]]*(.*)$ ]]; do
        name="${BASH_REMATCH[1]}"
        rest="${BASH_REMATCH[2]}"
        case "$name" in
            PATH|LD_*|DYLD_*|BASH_ENV|ENV|IFS|PS4|SHELLOPTS|BASHOPTS|PROMPT_COMMAND|GIT_SSH_COMMAND|GIT_EXEC_PATH|NODE_OPTIONS|PYTHONPATH|PERL5OPT|GCONV_PATH|LOCPATH|EXECIGNORE) return 0 ;;
        esac
    done
    return 1
}

# Allowlist: the safe-path override applies only when EVERY segment of the
# command is blank, an accepted safe rm, or a bare `NAME=value` assignment
# (uppercase name not on the risky list, value free of quoting, expansion,
# grouping and redirection characters). Anything else (export, declare, unset,
# eval, source, hash, alias, function, subshell, echo, cd, ...) can change how a
# later rm resolves, so it disables the override. Over-denial is intended.
_ASSIGN_ONLY='^[[:space:]]*([ABCDEFGHIJKLMNOPQRSTUVWXYZ_][ABCDEFGHIJKLMNOPQRSTUVWXYZ_0-9]*)=([^][\"'"'"'\\$`(){}<>[:space:]]*)[[:space:]]*$'
_segment_is_inert() {
    local seg="$1"
    [[ "$seg" =~ ^[[:space:]]*(true|false|:)?[[:space:]]*$ ]] && return 0
    if [[ "$seg" =~ $_ASSIGN_ONLY ]]; then
        _env_prefix_is_risky "$seg" && return 1
        return 0
    fi
    return 1
}

_all_segments_allowlisted() {
    local seg
    while IFS= read -r seg; do
        _segment_is_inert "$seg" && continue
        _segment_is_safe "$seg" || return 1
    done <<< "$1"
    return 0
}

_segment_is_safe() {
    local seg="$1" safe
    [[ "$seg" == *".."* ]] && return 1
    _env_prefix_is_risky "$seg" && return 1
    [[ "$seg" =~ $_DOT_GLOB ]] && return 1
    for safe in "${SAFE_PATTERNS[@]}"; do
        [[ "$seg" =~ $safe ]] && return 0
    done
    return 1
}

# Succeeds when every segment hitting $1 is safe and at least one segment hits
# (a pattern that only matches across segments, like `curl x | sh`, is unsafe).
_blocked_hits_all_safe() {
    local pat="$1" flat seg hit=false
    # Strip fd duplication (2>&1) first: its `&` is not a command separator, and removing it hides no command.
    flat=$(printf '%s' "$COMMAND" | sed -E 's/[0-9]*>&[0-9]+//g' | tr ';&|\r' '\n')
    _all_segments_allowlisted "$flat" || return 1
    while IFS= read -r seg; do
        printf '%s' "$seg" | grep -qE "$pat" || continue
        hit=true
        _segment_is_safe "$seg" || return 1
    done <<< "$flat"
    "$hit"
}

# A recursive rm whose target IS a temp root, or a bare glob directly under
# one, wipes every tenant of the temp dir. The target is normalized first
# (quotes and backslashes dropped, a glued trailing redirect cut, repeated and
# trailing slashes and `/./` collapsed, `..` resolved lexically) so `//tmp`,
# `/tmp/x/../*`, `/t\mp` and `"$TMPDIR"/*` cannot hide. Single-level brace
# alternatives are expanded and every alternative is checked. A named child
# (`/tmp/loki-run.abc123`, `/tmp/foo*`) is not a bare glob and stays ok.
_normalize_rm_target() {
    local t="${1%%[<>]*}" prev="" comp joined="" sc
    local -a parts=() stack=()
    t="${t//[\"\'\\]/}"
    while [ "$t" != "$prev" ]; do
        prev="$t"
        t="${t//\/\//\/}"
        t="${t//\/.\//\/}"
    done
    if [[ "$t" == */* ]]; then
        IFS=/ read -r -a parts <<< "$t"
        for comp in ${parts[@]+"${parts[@]}"}; do
            case "$comp" in
                ''|.) ;;
                ..)
                    # A dotdot that would pop a temp root component is
                    # unresolvable lexically ($TMPDIR/.. is the root's parent
                    # on some hosts): report the temp root itself (deny).
                    joined=""
                    for sc in ${stack[@]+"${stack[@]}"}; do joined="${joined}/${sc}"; done
                    case "$joined" in
                        /tmp|/var/tmp|/private/tmp|/private/var/tmp|'/$TMPDIR'|'/${TMPDIR}')
                            printf '%s' "/tmp"
                            return 0
                            ;;
                    esac
                    joined=""
                    if [ "${#stack[@]}" -gt 1 ] || { [ "${#stack[@]}" -eq 1 ] && [[ "$t" == /* ]]; }; then
                        unset 'stack[${#stack[@]}-1]'
                    fi
                    ;;
                *) stack+=("$comp") ;;
            esac
        done
        for comp in ${stack[@]+"${stack[@]}"}; do joined="${joined}/${comp}"; done
        if [[ "$t" == /* ]]; then
            t="${joined:-/}"
        else
            t="${joined#/}"
        fi
    fi
    while [[ "$t" == */. && "$t" != "/." ]]; do t="${t%/.}"; done
    while [[ "$t" == */ && "$t" != "/" ]]; do t="${t%/}"; done
    printf '%s' "$t"
}

# Expand single-level comma brace groups into the global _ALTS array without
# a subshell. Fails closed (returns 1) on nested braces, `{x..y}` ranges, or
# more than 64 alternatives; the caller denies.
_BRACE_CAP=64
_expand_braces() {
    local s="$1" cur pre body post b alt
    local -a work=("$s")
    local temp=false
    _ALTS=()
    # Fail-closed rules (nested braces, ranges, cap, residual groups) apply to
    # every target except a plain relative path (no leading / ~ $ {, no `..`
    # component). The run-owned LOKI_RUN_TMP variable is also exempt.
    local q="${s//[\"\'\\]/}" stripped
    temp=true
    case "$q" in
        '$LOKI_RUN_TMP'|'$LOKI_RUN_TMP/'*|'${LOKI_RUN_TMP}'|'${LOKI_RUN_TMP}/'*) temp=false ;;
        /*|'~'*|'$'*|'{'*) ;;
        *)
            if [[ "/${q}/" != *"/../"* ]]; then temp=false; fi
            ;;
    esac
    if $temp; then
        # Drop parameter expansions (innermost first) so `${A:-${B}}` is not nesting.
        stripped="$s"
        while [[ "$stripped" =~ \$\{[^\{\}]*\} ]]; do
            stripped="${stripped/"${BASH_REMATCH[0]}"/}"
        done
        # A numeric range under a non-TMPDIR variable only appends digits, so it
        # cannot build a temp root (`$BUILD_DIR/shard{1..4}`).
        if [[ "$q" =~ ^\$\{?([A-Za-z_][A-Za-z0-9_]*) && "${BASH_REMATCH[1]}" != TMPDIR ]]; then
            while [[ "$stripped" =~ \{-?[0-9]+\.\.-?[0-9]+\} ]]; do
                stripped="${stripped/"${BASH_REMATCH[0]}"/}"
            done
        fi
        if [[ "$stripped" =~ \{[^\}]*\{ ]] || [[ "$stripped" =~ \{[^\}]*\.\.[^\}]*\} ]]; then
            return 1
        fi
    fi
    while [ "${#work[@]}" -gt 0 ]; do
        cur="${work[0]}"
        work=("${work[@]:1}")
        if [[ "$cur" =~ ^((\$\{[^\}]*\}|[^\{])*)\{([^\}]*,[^\}]*)\}(.*)$ ]]; then
            pre="${BASH_REMATCH[1]}"; body="${BASH_REMATCH[3]}"; post="${BASH_REMATCH[4]}"
            b="$body"
            while :; do
                alt="${b%%,*}"
                work+=("${pre}${alt}${post}")
                [[ "$b" == *,* ]] || break
                b="${b#*,}"
            done
            [ $(( ${#work[@]} + ${#_ALTS[@]} )) -le "$_BRACE_CAP" ] || { $temp && return 1; return 2; }
        else
            # A comma group the regex could not peel off stays unexpanded.
            if $temp && [[ "$cur" =~ \{[^\}]*,[^\}]*\} ]]; then
                return 1
            fi
            _ALTS+=("$cur")
            [ $(( ${#work[@]} + ${#_ALTS[@]} )) -le "$_BRACE_CAP" ] || { $temp && return 1; return 2; }
        fi
    done
    return 0
}

# A component is glob-only when it is only `*`, `?`, `.`, or when it holds a
# `[` with no literal prefix before it (bracket parsing is ambiguous: `[!]]`,
# `[]a]`, `[=a=]`, so fail closed).
_glob_only() {
    local c="$1" pre
    [[ "$c" =~ ^[*?.]+$ ]] && return 0
    if [[ "$c" == *"["* ]]; then
        pre="${c%%\[*}"
        [[ "$pre" =~ ^[*?.]*$ ]] && return 0
    fi
    return 1
}
_temp_target_is_root_or_glob() {
    local t rest
    t=$(_normalize_rm_target "$1")
    case "$t" in
        /tmp|/var/tmp|/private/tmp|/private/var/tmp|'$TMPDIR'|'${TMPDIR}') return 0 ;;
        /private/var/tmp/*) rest="${t#/private/var/tmp/}" ;;
        /private/tmp/*) rest="${t#/private/tmp/}" ;;
        /var/tmp/*) rest="${t#/var/tmp/}" ;;
        /tmp/*) rest="${t#/tmp/}" ;;
        '$TMPDIR'/*) rest="${t#\$TMPDIR/}" ;;
        '${TMPDIR}'/*) rest="${t#\$\{TMPDIR\}/}" ;;
        /private/var/tmp*) rest="${t#/private/var/tmp}"; _glob_only "$rest"; return ;;
        /private/tmp*) rest="${t#/private/tmp}"; _glob_only "$rest"; return ;;
        /var/tmp*) rest="${t#/var/tmp}"; _glob_only "$rest"; return ;;
        /tmp*) rest="${t#/tmp}"; _glob_only "$rest"; return ;;
        '$TMPDIR'*) rest="${t#\$TMPDIR}"; _glob_only "$rest"; return ;;
        '${TMPDIR}'*) rest="${t#\$\{TMPDIR\}}"; _glob_only "$rest"; return ;;
        *) return 1 ;;
    esac
    # first component made only of glob characters, dots and bracket expressions
    _glob_only "${rest%%/*}" && return 0
    return 1
}

_rm_target_is_temp_root_or_glob() {
    local alt
    if [[ "$1" == *"{"* ]]; then
        _expand_braces "$1" || {
            # 1 = fail closed (temp target); 2 = over cap on a non-temp target
            [ "$?" -eq 2 ] && return 1
            return 0
        }
        for alt in ${_ALTS[@]+"${_ALTS[@]}"}; do
            _temp_target_is_root_or_glob "$alt" && return 0
        done
        return 1
    fi
    _temp_target_is_root_or_glob "$1"
}

# P12-26g-c: residual shapes that reach a temp root or the filesystem root
# without naming it. Each helper returns 0 to DENY (fail closed).
_RUN_TMP_RE='^/([^/]+/)*loki-run\.[A-Za-z0-9]+$'
_run_tmp_valid() {
    local v="${LOKI_RUN_TMP:-}"
    [[ "$v" =~ $_RUN_TMP_RE ]] || return 1
    [[ "/${v}/" != *"/../"* && "/${v}/" != *"/./"* ]]
}

# A component that can expand to `..`: a literal `..`, one built by gluing
# variables onto dots (`..$X`, `.$X.`; X may be empty or `.`), or a dot-leading
# glob (`.?`, `.*`, `..*`, `.[.]`; bash < 5.2 has no globskipdots, so these
# match `..`). Worst case is assumed everywhere.
_is_dotdotish() {
    local c="$1" s="$1"
    [[ "$c" == *.* ]] || return 1
    while [[ "$s" =~ (\$\{[^\}]*\}|\$[[:alpha:]_][[:alnum:]_]*) ]]; do
        s="${s/"${BASH_REMATCH[0]}"/}"
    done
    [ "$s" = "." ] && [ "$s" = "$c" ] && return 1
    [[ "$s" =~ ^\.[.*?]*$ ]] || [[ "$s" =~ ^\.[.*?]*\[ ]]
}

_has_dotdot_component() {
    local c
    local -a p=()
    [[ "$1" == *.* ]] || return 1
    IFS=/ read -r -a p <<< "$1"
    for c in ${p[@]+"${p[@]}"}; do _is_dotdotish "$c" && return 0; done
    return 1
}

# Lexical resolve of an absolute path; `..` (or a possible `..`) at the root
# stays at the root.
_lex_resolve() {
    local comp out=""
    local -a parts=() stack=()
    IFS=/ read -r -a parts <<< "$1"
    for comp in ${parts[@]+"${parts[@]}"}; do
        case "$comp" in
            ''|.) ;;
            *)
                if _is_dotdotish "$comp"; then
                    [ "${#stack[@]}" -gt 0 ] && unset 'stack[${#stack[@]}-1]'
                else
                    stack+=("$comp")
                fi
                ;;
        esac
    done
    for comp in ${stack[@]+"${stack[@]}"}; do out="${out}/${comp}"; done
    printf '%s' "${out:-/}"
}

# Resolved path is a temp root, a bare temp glob, or an ancestor of a temp root.
_resolved_reaches_temp() {
    case "$1" in
        /|/tmp|/var|/var/tmp|/private|/private/tmp|/private/var|/private/var/tmp) return 0 ;;
    esac
    _temp_target_is_root_or_glob "$1"
}

# `..` climbing from a known base: deny when the result leaves the base or
# reaches a temp root; an unknown or relative base is unresolvable (deny).
_dotdot_escapes_base() {
    local base="$1" rel="$2" res
    [[ "$base" == /* ]] || return 0
    base=$(_lex_resolve "$base")
    res=$(_lex_resolve "${base}/${rel}")
    _resolved_reaches_temp "$res" && return 0
    [[ "$res" == "$base" || "$res" == "$base"/* ]] || return 0
    return 1
}

# Absolute path an empty or defaulted variable can build: deny when it is, or
# climbs to, a temp root or the filesystem root, or holds a glob root.
_abs_path_deny() {
    _resolved_reaches_temp "$(_lex_resolve "$1")" && return 0
    _alt_extra_deny "$1"
}

_alt_extra_deny() {
    local a="$1" name="" mod="" rest="" rest0="" r n c1 c2 c3 w combined
    local multi=false
    if [[ "$a" =~ ^\$\{([A-Za-z_][A-Za-z0-9_]*)([^\}]*)\}(.*)$ ]]; then
        name="${BASH_REMATCH[1]}"; mod="${BASH_REMATCH[2]}"; rest="${BASH_REMATCH[3]}"
    elif [[ "$a" =~ ^\$([A-Za-z_][A-Za-z0-9_]*)(.*)$ ]]; then
        name="${BASH_REMATCH[1]}"; rest="${BASH_REMATCH[2]}"
    fi
    rest0="$rest"
    if [ -n "$name" ]; then
        # Strip every further leading expansion ($X$Y/..., "$X""$Y"/...).
        while [[ "$rest" =~ ^(\$\{[[:alpha:]_][[:alnum:]_]*[^\}]*\}|\$[[:alpha:]_][[:alnum:]_]*)(.*)$ ]]; do
            multi=true
            rest="${BASH_REMATCH[2]}"
        done
        # A default or alternative word can supply the root: ${X:-/}tmp/*,
        # ${X:-/tmp}. Check the word plus the rest as the path it can build.
        if [ -n "$mod" ] && [ "$name" != "LOKI_RUN_TMP" ]; then
            case "$mod" in
                :-*|:=*|:+*) w="${mod:2}" ;;
                -*|=*|+*) w="${mod:1}" ;;
                *) w="" ;;
            esac
            combined="${w}${rest0}"
            if [[ "$combined" == /* ]]; then
                _abs_path_deny "$combined" && return 0
            fi
        fi
        case "$name" in
            LOKI_RUN_TMP*)
                [ "$name" = "LOKI_RUN_TMP" ] || return 0
                [ -z "$mod" ] || return 0
                "$multi" && return 0
                _run_tmp_valid || return 0
                [ -z "$rest" ] && return 1
                [[ "$rest" == /* ]] || return 0
                _has_dotdot_component "$rest" && return 0
                [[ "$rest" =~ $_DOT_GLOB ]] && return 0
                return 1
                ;;
            TMPDIR) "$multi" || return 1 ;;
            HOME)
                if ! "$multi"; then
                    _has_dotdot_component "$rest" || return 1
                    _dotdot_escapes_base "${HOME:-}" "$rest"
                    return
                fi
                ;;
        esac
        _has_dotdot_component "$rest" && return 0
        if [[ "$rest" == /* ]]; then
            r="$rest"
            while [[ "$r" == /* || "$r" == ./* ]]; do r="${r#/}"; r="${r#./}"; done
            case "$r" in ''|'*'*|'?'*|'['*|'{'*) return 0 ;; esac
            # An unset variable makes the rest an absolute path: deny when it
            # is, or climbs to, a temp root, or any component holds a glob.
            # The only brace left after expansion that stays ok is a numeric
            # range glued to a literal prefix in the last component.
            local lastc="${rest##*/}" headp="${rest%/*}"
            [[ "$headp" == *[\*\?\[\{]* ]] && return 0
            [[ "$lastc" == *[\*\?\[]* ]] && return 0
            if [[ "$lastc" == *"{"* ]]; then
                [[ "$lastc" =~ ^[^\{]+\{-?[0-9]+\.\.-?[0-9]+\}$ ]] || return 0
            fi
            _resolved_reaches_temp "$(_lex_resolve "$rest")" && return 0
        fi
        return 1
    fi
    # shellcheck disable=SC2088 # literal tilde in a string being inspected
    case "$a" in
        '~'|'~/'*)
            rest="${a#\~}"
            _has_dotdot_component "$rest" || return 1
            _dotdot_escapes_base "${HOME:-}" "$rest"
            return
            ;;
        '~+'*|'~-'*)
            # PWD / OLDPWD: OLDPWD is unknown, so a glob, dotdot or bare form denies.
            rest="${a#\~?}"
            [ -z "$rest" ] && return 0
            [[ "$rest" == /* ]] || return 1
            r="${rest#/}"
            case "$r" in ''|'*'*|'?'*|'['*|'{'*) return 0 ;; esac
            _has_dotdot_component "$rest" && return 0
            return 1
            ;;
        '$'*|'{'*) return 1 ;;
        /*)
            n="$a"
            r=""
            while [ "$n" != "$r" ]; do r="$n"; n="${n//\/\//\/}"; n="${n//\/.\//\/}"; done
            if _has_dotdot_component "$n"; then
                n=$(_lex_resolve "$n")
                _resolved_reaches_temp "$n" && return 0
            fi
            n="${n#/}"
            c1="${n%%/*}"
            c2=""
            [[ "$n" == */* ]] && { c2="${n#*/}"; c2="${c2%%/*}"; }
            case "$c1" in *[\*\?\[]*) return 0 ;; esac
            case "$c2" in *[\*\?\[]*) [ "$c1" = "tmp" ] || return 0 ;; esac
            if [ "$c1" = "private" ] && [ "$c2" = "var" ]; then
                c3="${n#*/}"; c3="${c3#*/}"; c3="${c3%%/*}"
                case "$c3" in *[\*\?\[]*) return 0 ;; esac
            fi
            return 1
            ;;
    esac
    _has_dotdot_component "$a" || return 1
    _dotdot_escapes_base "$CWD" "$a"
}

# Over-cap groups cannot be enumerated: deny when any dot touches a brace,
# comma, glob, bracket or variable (a possible `..`), or a `*` alternative.
_OVERCAP_RE='\.\.|[{,]\.|\.[{},]|\.[^/,{}]*[*?[$]|[{,]\*[,}]'
_rm_target_extra_deny() {
    local q="${1%%[<>]*}" alt rc=0
    q="${q//[\"\'\\]/}"
    local -a alts=("$q")
    if [[ "$q" == *"{"* ]]; then
        _expand_braces "$q" || rc=$?
        [ "$rc" -eq 1 ] && return 0
        # Over cap (rc 2): a `.` or `..` alternative or a dot glued to a group
        # can build a dotdot component bash will expand; fail closed.
        if [ "$rc" -eq 2 ] && [[ "$q" =~ $_OVERCAP_RE ]]; then
            return 0
        fi
        [ "$rc" -eq 0 ] && alts=(${_ALTS[@]+"${_ALTS[@]}"})
    fi
    local stripped
    for alt in ${alts[@]+"${alts[@]}"}; do
        # A comma group the expander could not peel (a parameter expansion
        # inside it) is unenumerable: fail closed.
        if [ "$rc" -eq 0 ] && [[ "$alt" == *"{"* ]]; then
            stripped="$alt"
            while [[ "$stripped" =~ \$\{[^\{\}]*\} ]]; do
                stripped="${stripped/"${BASH_REMATCH[0]}"/}"
            done
            [[ "$stripped" =~ \{[^\}]*,[^\}]*\} ]] && return 0
        fi
        _alt_extra_deny "$alt" && return 0
    done
    return 1
}

# P12-26g-d: allow-grammar for recursive rm targets. A target is allowed only
# when, after quotes and braces are removed, it matches one of the shapes
# below; anything else denies (fail closed). It runs BEFORE the older
# temp-root checks, which still run on every target the grammar lets through.
#   (a) plain relative path: first component not a glob, never climbs above start
#   (b) absolute path outside every temp root and its ancestors, no glob in the
#       first two components (except /tmp/<name>*), no expansion inside it
#   (c) "$LOKI_RUN_TMP"[/...] with a valid LOKI_RUN_TMP
#   (d) $TMPDIR or ${TMPDIR} with no modifier, then /<non-glob name>
#   (e) $HOME or ~ then /..., staying inside HOME and off every temp root
#   (f) another named variable, then /<non-glob, non-dotdot name>
# Denied outright: positional or special parameters, ${!X}, ${#X}, $'..',
# $"..", command substitution, nested ${..${..}}, any ${X<modifier>} other than
# a whole-target :- or - default, and any expansion inside an absolute path.
# Every function below returns 0 to DENY.
_G_CAP=64
_g_expand() {
    local cur pre body post lo hi i span b alt
    local -a work=("$1")
    _G_ALTS=()
    while [ "${#work[@]}" -gt 0 ]; do
        cur="${work[0]}"
        work=("${work[@]:1}")
        # A leading sentinel keeps the regex free of an empty alternation.
        if [[ "@${cur}" =~ ^(.*[^$])\{([^\{\}]*)\}(.*)$ ]]; then
            pre="${BASH_REMATCH[1]#@}"; body="${BASH_REMATCH[2]}"; post="${BASH_REMATCH[3]}"
            if [[ "$body" =~ ^(-?[0-9]+)\.\.(-?[0-9]+)$ ]]; then
                lo="${BASH_REMATCH[1]}"; hi="${BASH_REMATCH[2]}"
                [ "${#lo}" -le 6 ] && [ "${#hi}" -le 6 ] || return 2
                case "$lo" in -*) lo=$(( -(10#${lo#-}) )) ;; *) lo=$(( 10#$lo )) ;; esac
                case "$hi" in -*) hi=$(( -(10#${hi#-}) )) ;; *) hi=$(( 10#$hi )) ;; esac
                span=$(( hi - lo )); [ "$span" -lt 0 ] && span=$(( -span ))
                [ "$span" -lt "$_G_CAP" ] || return 2
                i="$lo"
                while :; do
                    work+=("${pre}${i}${post}")
                    [ "$i" -eq "$hi" ] && break
                    if [ "$lo" -le "$hi" ]; then i=$(( i + 1 )); else i=$(( i - 1 )); fi
                done
            elif [[ "$body" == *,* ]]; then
                b="$body"
                while :; do
                    alt="${b%%,*}"
                    work+=("${pre}${alt}${post}")
                    [[ "$b" == *,* ]] || break
                    b="${b#*,}"
                done
            else
                return 1
            fi
        else
            [[ "$cur" =~ (^|[^$])\{ ]] && return 1
            _G_ALTS+=("$cur")
        fi
        [ $(( ${#work[@]} + ${#_G_ALTS[@]} )) -le "$_G_CAP" ] || return 2
    done
    return 0
}

# After the first variable, a component that is exactly $name or ${name}
# (not TMPDIR or HOME) is folded to a plain word; the glob and dotdot checks
# then judge the folded path.
_g_fold_vars() {
    local rest="$1" c out="" n
    local -a p=()
    [[ "$rest" == /* ]] || { printf '%s' "$rest"; return; }
    IFS=/ read -r -a p <<< "${rest#/}"
    for c in ${p[@]+"${p[@]}"}; do
        if [[ "$c" =~ ^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$ ]]; then
            n="${BASH_REMATCH[1]}"
            case "$n" in TMPDIR|HOME) ;; *) c="v" ;; esac
        fi
        out="${out}/${c}"
    done
    [[ "$rest" == */ ]] && out="${out}/"
    printf '%s' "$out"
}

# Rest after a variable: "/" then a non-glob first component, and no
# dotdot-capable component anywhere.
_g_named_rest_deny() {
    local rest="$1" c first=true
    local -a p=()
    [[ "$rest" == /* ]] || return 0
    IFS=/ read -r -a p <<< "${rest#/}"
    [ "${#p[@]}" -gt 0 ] || return 0
    for c in "${p[@]}"; do
        _is_dotdotish "$c" && return 0
        if $first; then
            [ -n "$c" ] || return 0
            [[ "$c" == *[\*\?\[]* ]] && return 0
            first=false
        fi
    done
    return 1
}

_g_home_deny() {
    local rest="$1" home="${HOME:-}" hr res
    [[ "$home" == /* ]] || return 0
    [ -n "$rest" ] || return 0
    [[ "$rest" == /* ]] || return 0
    hr=$(_lex_resolve "$home")
    [ "$hr" != "/" ] || return 0
    _resolved_reaches_temp "$hr" && return 0
    res=$(_lex_resolve "${hr}${rest}")
    _resolved_reaches_temp "$res" && return 0
    [[ "$res" == "$hr"/* ]] || return 0
    return 1
}

_g_abs_deny() {
    local a="$1" r n c1 c2 c3
    [[ "$a" == *'$'* ]] && return 0
    [[ "$a" =~ $_DOT_GLOB ]] && return 0
    r=$(_lex_resolve "$a")
    _resolved_reaches_temp "$r" && return 0
    n="${r#/}"
    c1="${n%%/*}"
    c2=""
    [[ "$n" == */* ]] && { c2="${n#*/}"; c2="${c2%%/*}"; }
    case "$c1" in *[\*\?\[]*) return 0 ;; esac
    case "$c2" in *[\*\?\[]*) [ "$c1" = "tmp" ] || return 0 ;; esac
    if [ "$c1" = "private" ] && [ "$c2" = "var" ]; then
        c3="${n#*/}"; c3="${c3#*/}"; c3="${c3%%/*}"
        case "$c3" in *[\*\?\[]*) return 0 ;; esac
    fi
    return 1
}

_g_rel_deny() {
    local a="$1" c depth=0 seen=false
    local -a p=()
    [[ "$a" == *'$'* ]] && return 0
    IFS=/ read -r -a p <<< "$a"
    for c in ${p[@]+"${p[@]}"}; do
        case "$c" in
            '') continue ;;
            .) seen=true; continue ;;
            ..) depth=$(( depth - 1 )); [ "$depth" -ge 0 ] || return 0; continue ;;
        esac
        _is_dotdotish "$c" && return 0
        if ! $seen; then
            seen=true
            case "$c" in [\*\?\[]*) return 0 ;; esac
        fi
        depth=$(( depth + 1 ))
    done
    [ "$depth" -gt 0 ] && return 1
    return 0
}

_g_alt_deny() {
    local a="$1" name rest w
    [ -n "$a" ] || return 0
    # Whole-target default: ${N:-W} or ${N-W}, N not TMPDIR, W a variable, a
    # relative word with no leading glob, or an allowed absolute path.
    if [[ "$a" =~ ^\$\{([A-Za-z_][A-Za-z0-9_]*)(:-|-)(.*)\}$ ]]; then
        name="${BASH_REMATCH[1]}"; w="${BASH_REMATCH[3]}"
        [ "$name" != "TMPDIR" ] && [ "$name" != "HOME" ] || return 0
        [ -n "$w" ] || return 0
        if [[ "$w" =~ ^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$ ]]; then
            [ "${BASH_REMATCH[1]}" != "TMPDIR" ] && [ "${BASH_REMATCH[1]}" != "HOME" ] || return 0
            return 1
        fi
        [[ "$w" == *'$'* || "$w" == *'{'* || "$w" == *'}'* ]] && return 0
        _g_alt_deny "$w"
        return
    fi
    # ${TMPDIR:-<temp root>}/<named child>
    if [[ "$a" =~ ^\$\{TMPDIR:-(/[^\}\$]*)\}(/.*)$ ]]; then
        w="${BASH_REMATCH[1]}"; rest="${BASH_REMATCH[2]}"
        case "$(_lex_resolve "$w")" in
            /tmp|/var/tmp|/private/tmp|/private/var/tmp) ;;
            *) return 0 ;;
        esac
        [[ "$rest" == *'$'* ]] && return 0
        _g_named_rest_deny "$rest"
        return
    fi
    # ${N:?} and ${N:?msg} guards behave exactly like a bare ${N}.
    if [[ "$a" =~ ^\$\{([A-Za-z_][A-Za-z0-9_]*):\?[^\}\$\{]*\}(.*)$ ]]; then
        a="\${${BASH_REMATCH[1]}}${BASH_REMATCH[2]}"
    fi
    # shellcheck disable=SC2088 # literal tilde in a string being inspected
    case "$a" in
        '$'*)
            if [[ "$a" =~ ^\$\{([A-Za-z_][A-Za-z0-9_]*)\}(.*)$ ]] || [[ "$a" =~ ^\$([A-Za-z_][A-Za-z0-9_]*)(.*)$ ]]; then
                name="${BASH_REMATCH[1]}"; rest="${BASH_REMATCH[2]}"
            else
                return 0
            fi
            case "$name" in
                LOKI_RUN_TMP|HOME|TMPDIR) ;;
                *) rest=$(_g_fold_vars "$rest") ;;
            esac
            [[ "$rest" == *'$'* || "$rest" == *'{'* || "$rest" == *'}'* ]] && return 0
            [ -z "$rest" ] || [[ "$rest" == /* ]] || return 0
            case "$name" in
                LOKI_RUN_TMP)
                    _run_tmp_valid || return 0
                    [ -z "$rest" ] && return 1
                    _has_dotdot_component "$rest" && return 0
                    [[ "$rest" =~ $_DOT_GLOB ]] && return 0
                    return 1
                    ;;
                HOME) _g_home_deny "$rest"; return ;;
                *)
                    # A whole-target named variable (rm -r "$dir") is allowed;
                    # TMPDIR bare names the temp root itself.
                    if [ -z "$rest" ]; then
                        [ "$name" != "TMPDIR" ] || return 0
                        return 1
                    fi
                    _g_named_rest_deny "$rest"
                    return
                    ;;
            esac
            ;;
        '~'|'~/'*)
            [[ "$a" == *'$'* ]] && return 0
            _g_home_deny "${a#\~}"
            return
            ;;
        '~'*|'{'*|*'{'*|*'}'*) return 0 ;;
        /*) _g_abs_deny "$a"; return ;;
    esac
    _g_rel_deny "$a"
}

_rm_grammar_deny() {
    local t="${1%%[<>]*}" q alt rc=0
    [ -n "$t" ] || return 1
    # $' and $" open ANSI-C / locale quoting; a $$ before the quote is a PID.
    [[ "$t" =~ (^|[^$])\$[\'\"] ]] && return 0
    q="${t//[\"\'\\]/}"
    # find -exec rm -r {} + / \; : a bare {} is find's placeholder, not a brace.
    [ "$q" = "{}" ] && return 1
    [[ "$q" == *'`'* || "$q" == *'$('* ]] && return 0
    # $$ is a PID only mid-component (/tmp/test-$$); a leading $$ denies below.
    while [[ "$q" =~ ^(.*[^/\$])\$\$(.*)$ ]]; do q="${BASH_REMATCH[1]}0${BASH_REMATCH[2]}"; done
    local -a alts=("$q")
    if [[ "$q" == *"{"* ]]; then
        _g_expand "$q" || rc=$?
        [ "$rc" -eq 1 ] && return 0
        if [ "$rc" -eq 2 ]; then
            # Over the cap: only a named relative first component, no
            # expansion and no dot trick, can be left unexpanded.
            [[ "$q" =~ ^[A-Za-z0-9_-][A-Za-z0-9._-]*/ ]] || return 0
            [[ "$q" == *'$'* ]] && return 0
            [[ "$q" =~ $_OVERCAP_RE ]] && return 0
            return 1
        fi
        alts=(${_G_ALTS[@]+"${_G_ALTS[@]}"})
    fi
    for alt in ${alts[@]+"${alts[@]}"}; do
        _g_alt_deny "$alt" && return 0
    done
    return 1
}

# `rm`, `/bin/rm`, `\rm`, `"rm"` all name rm.
_is_rm_token() {
    local x="${1//[\"\'\\]/}"
    [ "${x##*/}" = "rm" ]
}

_segment_rm_hits_temp_root() {
    local seg="$1" tok recursive=false seen_rm=false
    local -a words
    # Command substitution and grouping open a new command word: split on them.
    [[ "$seg" == *'`'* ]] && seg="${seg//\`/ \$( }"
    seg="${seg//[()\`]/ }"
    read -r -a words <<< "$seg"
    for tok in ${words[@]+"${words[@]}"}; do
        if ! $seen_rm; then
            _is_rm_token "$tok" && seen_rm=true
            continue
        fi
        case "$tok" in
            --recursive) recursive=true ;;
            -*) [[ "$tok" =~ ^-[[:alpha:]]*[rR] ]] && recursive=true ;;
        esac
    done
    $seen_rm && $recursive || return 1
    seen_rm=false
    for tok in ${words[@]+"${words[@]}"}; do
        if ! $seen_rm; then
            _is_rm_token "$tok" && seen_rm=true
            continue
        fi
        case "$tok" in -*) continue ;; esac
        [ -n "${tok//[\"\'\\]/}" ] || continue
        # Fail closed before the hook timeout (Claude Code treats it as allow).
        [ $((SECONDS - _RM_T0)) -ge "$_RM_BUDGET" ] && return 0
        _rm_grammar_deny "$tok" && return 0
        _rm_target_is_temp_root_or_glob "$tok" && return 0
        _rm_target_extra_deny "$tok" && return 0
    done
    return 1
}

_RM_T0=$SECONDS
_RM_BUDGET=20
# P12-26g-d: inspect only real command words. Quoted data of a final-in-pipeline
# printf/echo/cat (and a cat heredoc body) is masked; any construct that can run
# data as code (eval, shells, $( ), backticks, pipes into them) disables masking.
_inspect_mask() { # a function, not a heredoc inside $( ): see _host_guard_classify (bash 3.2)
    python3 - <<'PY'
import os
import re
import sys

cmd = os.environ.get("_LOKI_MASK_CMD", "")
DATA = {"printf", "echo", "cat"}
RISKY_WORD = re.compile(
    r"(^|[^\w./-])(eval|source|sh|bash|zsh|dash|ksh|xargs|exec|python3?|perl|ruby|node|ssh|find|parallel)(?![\w-])"
)
DOT_CMD = re.compile(r"(^|[;&|\n(]\s*)\.\s")


def emit(text):
    sys.stdout.write(text)
    raise SystemExit(0)


# Any construct that can turn data into code disables masking entirely.
# ANSI-C / locale quoting ($' $") hides quote boundaries from this walker.
if re.search(r"\x60|\$\(|<\(|>\(|\$['\"]", cmd) or RISKY_WORD.search(cmd) or DOT_CMD.search(cmd):
    emit(cmd)

n = len(cmd)
out = list(cmd)
HEREDOC = re.compile(r"(?<!<)<<(?!<)-?\s*([\"']?)([A-Za-z_]\w*)\1")
ASSIGN = re.compile(r"^\s*[A-Za-z_]\w*=\S*\s+")


def is_data(text):
    while ASSIGN.match(text):
        text = ASSIGN.sub("", text, count=1)
    m = re.match(r"\s*(\S+)", text)
    if not m or m.group(1) not in DATA:
        return False
    if m.group(1) == "printf" and re.search(r"(^|\s)-v", text):
        return False
    return True


def mask(s, e):
    for k in range(s, e):
        if out[k] != "\n":
            out[k] = "x"


i = 0
unit_start = 0
spans = []
pending = []  # (delimiter, strip_tabs, mask_body)
unit_hd = []  # heredocs opened by an unquoted << in the current unit


def end_unit(end, piped):
    data = is_data(cmd[unit_start:end]) and not piped
    if data:
        for s, e in spans:
            mask(s, e)
    for delim, strip in unit_hd:
        pending.append((delim, strip, data))


while i < n:
    c = cmd[i]
    if c == "\\":
        i += 2
        continue
    if c == "#" and (i == 0 or cmd[i - 1] in " \t;&|()\n"):
        j = cmd.find("\n", i)
        i = n if j < 0 else j
        continue
    if c == "<" and cmd.startswith("<<", i):
        m = HEREDOC.match(cmd, i)
        if m:
            unit_hd.append((m.group(2), cmd.startswith("<<-", i)))
            i = m.end()
            continue
    if c == "'":
        j = cmd.find("'", i + 1)
        if j < 0:
            emit(cmd)
        spans.append((i + 1, j))
        i = j + 1
        continue
    if c == '"':
        j = i + 1
        while j < n and cmd[j] != '"':
            j += 2 if cmd[j] == "\\" else 1
        if j >= n:
            emit(cmd)
        spans.append((i + 1, j))
        i = j + 1
        continue
    if c in ";&|\n":
        piped = c == "|" and cmd[i + 1:i + 2] != "|"
        end_unit(i, piped)
        spans = []
        unit_hd = []
        if c == "\n" and pending:
            pos = i + 1
            for delim, strip, do_mask in pending:
                while pos < n:
                    nl = cmd.find("\n", pos)
                    stop = n if nl < 0 else nl
                    line = cmd[pos:stop]
                    if (line.lstrip("\t") if strip else line) == delim:
                        pos = stop
                        break
                    if do_mask:
                        mask(pos, stop)
                    pos = stop + 1
            pending = []
            i = pos
            unit_start = i
            continue
        i += 1
        unit_start = i
        continue
    i += 1
end_unit(n, False)
emit("".join(out))
PY
}
_INSPECT=$(_LOKI_MASK_CMD="$COMMAND" _inspect_mask) || _INSPECT="$COMMAND"
[ -n "$_INSPECT" ] || _INSPECT="$COMMAND"
_flat_for_temp_root=$(printf '%s' "$_INSPECT" | sed -E 's/[0-9]*>&[0-9]+//g' | tr ';&|\r' '\n')
while IFS= read -r _seg; do
    if _segment_rm_hits_temp_root "$_seg"; then
        deny "Blocked: recursive delete of a temp root or a bare glob under it"
    fi
done <<< "$_flat_for_temp_root"

# Policy self-protection (lane A2): a build session may READ .loki/policy and .loki/policies.* (it follows the
# policy, nothing there is secret) and may MENTION them or the approve command, but may not change them or
# approve a decision. Per segment (split on ; & | newline CR, after dropping N>&M and >/dev/null redirects), a
# segment that names the path or the approve command (loki policy approve, quoted words allowed; check.js with
# --approve as its first argument) must be a plain read: a reader tool, read-only git (diff, log, show, status,
# blame, never with --output or --ext-diff) or git commit (a message that mentions them), with no redirect,
# substitution or grouping. Anything else is refused (fail closed), with what matched in the reason. The readers
# have no option that writes a file or runs a command: rg (--pre runs a command), less (! shell escape, -o log
# file), file (-C writes a magic file) and diff are left out. Not a security boundary: a session that sets out to
# defeat it can (it runs as the same OS user and can read the signing key); see `loki policy help`.
_POLICY_PATH='\.loki/polic(y|ies)|parts-off\.json'
_POLICY_APPROVE="loki[[:space:]]+[\"']?policy[\"']?[[:space:]]+[\"']?approve|check\\.js[\"']?[[:space:]]+[\"']?--approve"
# What only a person may do in the production release (loki-ts/src/ship/cli.ts, commands/app_proof.ts accept): the command itself refuses inside a session, and that refusal reads a
# variable a session could unset, so the command is refused here too. Taking an outside part out of use or back (doctor --parts <id> --off, --on) is one of them. Looking (environments, holds, history) stays allowed.
_PERSON_ONLY="((loki|cli\\.ts|loki\\.js)[\"']?[[:space:]]+[\"']?deploy|internal[\"']?[[:space:]]+[\"']?ship)[\"']?[[:space:]]+[\"']?(to|yes|approve|accept|secrets|database|rollback|reconcile-data|recovery|incident|down)([\"'[:space:]]|$)|app-proof[\"']?[[:space:]]+[\"']?accept([\"'[:space:]]|$)|(policy|internal[\"']?[[:space:]]+[\"']?merge-policy)[\"']?[[:space:]]+[\"']?(allow|none)([\"'[:space:]]|$)|doctor[\"']?[[:space:]](.*[\"'[:space:]])?--(off|on)([\"'[:space:]]|$)"
_POLICY_READER='^[[:space:]]*(cat|ls|head|tail|wc|grep|egrep|fgrep|jq|stat|cmp|shasum|sha256sum)([[:space:]]|$)'
_POLICY_GIT_READ='^[[:space:]]*git[[:space:]]+(diff|log|show|status|blame|commit)([[:space:]]|$)'
_policy_segment_reads() { # $1: one segment; 0 when it can only read (or commit a message)
    local seg="$1"
    [[ "$seg" =~ $_POLICY_READER ]] || [[ "$seg" =~ $_POLICY_GIT_READ ]] || return 1
    case "$seg" in *'>'*|*'<'*|*'('*|*')'*|*'`'*|*'$'*|*--output*|*--ext-diff*) return 1 ;; esac
    return 0
}
_policy_guard() { # 0 with _POLICY_WHY set when a segment would approve or change the policy files
    local flat seg m
    flat=$(printf '%s' "$COMMAND" | sed -E 's/[0-9]*>&[0-9]+//g; s/[0-9]*>>?[[:space:]]*\/dev\/null//g' | tr ';&|\r' '\n')
    while IFS= read -r seg; do
        m=$(printf '%s' "$seg" | grep -oE "$_POLICY_APPROVE" | head -n 1)
        if [ -n "$m" ]; then
            _policy_segment_reads "$seg" && continue
            _POLICY_WHY="a build session must not approve a policy decision (matched '$m' in a command that is not a plain read: ${seg:0:160})"
            return 0
        fi
        m=$(printf '%s' "$seg" | grep -E "loki|internal" | grep -oE "$_PERSON_ONLY" | head -n 1)
        if [ -n "$m" ]; then
            _policy_segment_reads "$seg" && continue
            _POLICY_WHY="only a person may do this, from their own terminal (matched '$m' in a command that is not a plain read: ${seg:0:160})"
            return 0
        fi
        m=$(printf '%s' "$seg" | grep -oE "$_POLICY_PATH" | head -n 1)
        if [ -n "$m" ]; then
            _policy_segment_reads "$seg" && continue
            [ "$m" = "parts-off.json" ] && { _POLICY_WHY="a build session may read .loki/parts-off.json but not change it (matched '$m' in a command that is not a plain read: ${seg:0:160})"; return 0; }
            _POLICY_WHY="a build session may read .loki/policy and .loki/policies.* but not change them (matched '$m' in a command that is not a plain read: ${seg:0:160})"
            return 0
        fi
    done <<< "$flat"
    return 1
}
if _policy_guard; then
    deny "Blocked: $_POLICY_WHY"
fi

# Check for blocked patterns
for pattern in "${BLOCKED_PATTERNS[@]}"; do
    if echo "$COMMAND" | grep -qE "$pattern"; then
        _blocked_hits_all_safe "$pattern" && continue
        deny "Blocked: potentially dangerous command pattern detected"
    fi
done

# Log command to audit trail
LOKI_ROOT="${LOKI_TARGET_DIR:-$(git -C "$CWD" rev-parse --show-toplevel 2>/dev/null || printf '%s' "$CWD")}" # RELEASE D4: Loki's folder lives at the repository root, never under the cwd of one tool call (a <crates>/.loki/logs made Cargo read .loki as a workspace member)
LOG_DIR="$LOKI_ROOT/.loki/logs"
mkdir -p "$LOG_DIR"
printf '%s' "{\"timestamp\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"command\":$(echo "$COMMAND" | python3 -c 'import sys,json; print(json.dumps(sys.stdin.read()))')}" >> "$LOG_DIR/bash-audit.jsonl"
echo >> "$LOG_DIR/bash-audit.jsonl"

# Allow command. Compiled policy: no decision, the permission flow decides.
if "$COMPILED_POLICY"; then
    exit 0
fi
printf '%s' '{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow"}}'

exit 0
