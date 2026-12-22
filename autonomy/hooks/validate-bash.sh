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
wrappers = {"builtin", "busybox", "caffeinate", "chroot", "command", "env", "exec", "fakeroot", "flock", "gosu", "ionice", "nice",
            "nohup", "setsid", "stdbuf", "strace", "su-exec", "time", "timeout", "unbuffer", "watch"}
wrapper_value_options = {
    "env": {"-u", "--unset", "-C", "--chdir"},
    "exec": {"-a"},
    "time": {"-f", "--format", "-o", "--output"},
    "timeout": {"-k", "--kill-after", "-s", "--signal"},
    "nice": {"-n", "--adjustment"},
    "ionice": {"-c", "--class", "-n", "--classdata", "-p", "--pid", "-P", "--pgid", "-u", "--uid"},
    "stdbuf": {"-i", "--input", "-o", "--output", "-e", "--error"},
    "strace": {"-a", "-b", "-e", "-E", "-I", "-o", "-O", "-p", "-P", "-s", "-S", "-u", "-U", "-X"},
    "chroot": {"--userspec", "--groups"},
    "flock": {"-w", "--timeout", "-E", "--conflict-exit-code"},
    "watch": {"-n", "--interval"},
    "caffeinate": {"-t", "-w"},
}
# words a wrapper takes before the command it runs (timeout DURATION, chroot NEWROOT, flock FILE, gosu USER)
wrapper_leading_words = {"timeout": 1, "chroot": 1, "flock": 1, "gosu": 1, "su-exec": 1}
xargs_value_options = {"-a", "-d", "-E", "-I", "-L", "-n", "-P", "-R", "-s", "-S", "--arg-file", "--delimiter", "--eof", "--max-args",
                       "--max-chars", "--max-lines", "--max-procs", "--process-slot-var"}
shells = {"bash", "dash", "ksh", "sh", "zsh"}
assignment = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=.*$", re.S)
redirect_word = re.compile(r"^[0-9]*(?:>>?|<<?<?|&>>?|>&|<&|>\|)(.*)$", re.S)
# STASH-GUARD: an engine session (LOKI_E10_STAGE is set only by engine10/session.ts) never runs `git stash`. A session
# stopped between the stash and the pop left its whole change in the stash and the run delivered nothing.
STASH_REASON = "__git_stash__"
stash_guard = bool(os.environ.get("LOKI_E10_STAGE"))
shell_keywords = {"{", "!", "then", "do", "else", "elif", "if", "while", "until"}
git_value_options = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env", "--attr-source"}
# a command substitution inside a quoted word is one token to shlex, so it is read from the text
stash_substitution = re.compile(r"(?:\$\(|`)\s*(?:[^\s)`]*/)?git\s[^)`]*\bstash\b")
# A command that cannot be read gets the answer the guard already gives for text it cannot tokenize: it is refused.
UNPARSED = "command text could not be parsed safely"
UNREADABLE_NAME = "a command whose name is built at run time and cannot be read"
UNREADABLE_PIPE = "a script piped into a shell that cannot be read"


def git_stash(part):
    start = 0
    while start < len(part) and part[start] in shell_keywords:
        start += 1
    rest = part[start:]
    name, index = first_command(rest)
    args = rest[index + 1:]
    if name == "xargs":
        while args and args[0].startswith("-"):
            args = args[1:]
        name, args = (basename(args[0]), args[1:]) if args else ("", [])
    if name != "git":
        return False
    pos = 0
    while pos < len(args):
        if args[pos] in git_value_options:
            pos += 2
        elif args[pos].startswith("-"):
            pos += 1
        else:
            break
    return pos < len(args) and args[pos] == "stash"


def basename(value):
    return value.rstrip("/").rsplit("/", 1)[-1]


def words(value):
    lexer = shlex.shlex(value.replace("\n", " ; "), posix=True,
                        punctuation_chars=";&|()")
    lexer.whitespace_split = True
    lexer.commenters = ""
    return list(lexer)


def first_command(segment):
    # The command a segment runs: leading assignments, shell keywords and redirections are skipped, then every wrapper
    # (timeout, nice, ionice, nohup, setsid, stdbuf, env, command, exec, builtin, busybox, chroot, strace, ...) with its own options.
    index = 0
    while index < len(segment):
        if assignment.match(segment[index]) or segment[index] in shell_keywords:
            index += 1
            continue
        redirect = redirect_word.match(segment[index])
        if redirect:
            index += 1 if redirect.group(1) else 2
            continue
        break
    while index < len(segment):
        name = basename(segment[index])
        if name not in wrappers:
            return name, index
        index += 1
        leading = wrapper_leading_words.get(name, 0)
        options_done = False
        while index < len(segment):
            token = segment[index]
            if not options_done:
                if assignment.match(token):
                    index += 1
                    continue
                if token == "--":
                    options_done = True
                    index += 1
                    continue
                if name == "env" and token in {"-S", "--split-string"}:
                    return "__uninspectable_wrapper__", index
                if token in wrapper_value_options.get(name, set()):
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
    return "", index


VAR_REF = re.compile(r"\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\})")
ECHOED = re.compile(r"^\s*(?:echo|printf)\s+(?:-[A-Za-z]+\s+)*(?:%s\s+)?(.*?)\s*$", re.S)
# A substitution that is a whole word is read from the text as one placeholder word (its inner commands are checked on their own), so that
# $(git rev-parse --show-toplevel)/bin/tool is one word with a plain last part, and $(echo docker) ps names docker.
SUBST_WORD = re.compile(r"__LOKI_SUBST_([0-9]+)__")
SUBSTITUTED = {}
UNKNOWN = "\0"  # a variable assigned from a substitution whose text is not an echo: its value is not known, its commands were checked
DYNAMIC_NAME = re.compile(r"^(?:\$(?:[A-Za-z_{']|$)|__LOKI_SUBST_[0-9]+__$)")  # a backtick substitution is already a placeholder; a bare backtick word is text


def expand(word, variables):
    # $NAME, ${NAME}, ${NAME:-text} read from the command's own assignments, and $(echo text) as its text; None when anything else is left,
    # UNKNOWN when the word is one variable that holds the output of a substitution.
    whole = SUBST_WORD.fullmatch(word)
    if whole:
        echoed = ECHOED.match(SUBSTITUTED.get(int(whole.group(1)), ""))
        try:
            return " ".join(words(echoed.group(1))) if echoed else None
        except ValueError:
            return None
    unknown = []

    def value(match):
        name = match.group(1) or match.group(2)
        if name in variables:
            return variables[name]
        if match.group(3) is not None:
            return match.group(3)
        unknown.append(name)
        return ""

    text = VAR_REF.sub(value, word)
    if UNKNOWN in text:
        return UNKNOWN if VAR_REF.fullmatch(word) else None
    return None if unknown or "$" in text or "`" in text or SUBST_WORD.search(text) else text


def known(word, variables):
    # expand() when the value is known, else None
    text = expand(word, variables)
    return None if text == UNKNOWN else text


def assigned(part, variables):
    # A segment made only of assignments (also after export, declare, local, readonly) sets variables for the later segments.
    index = 0
    if part and basename(part[0]) in {"export", "declare", "typeset", "local", "readonly"}:
        index = 1
        while index < len(part) and part[index].startswith("-"):
            index += 1
    tokens = part[index:]
    if not tokens or not all(assignment.match(token) for token in tokens):
        return
    for token in tokens:
        key, _, raw = token.partition("=")
        text = expand(raw, variables)
        if text is None:
            if SUBST_WORD.fullmatch(raw):
                variables[key] = UNKNOWN
            else:
                variables.pop(key, None)
        else:
            variables[key] = text


HEREDOC_OPEN = re.compile(r"<<(-?)[ \t]*(\\?)(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\3")


def substitutions(text, mode="top"):
    # The (start, end, inner text) of each $( ) and backtick substitution bash runs, outside single quotes, nested ones too. A heredoc
    # body is skipped when its delimiter is quoted and scanned when it is not. None when the text cannot be scanned: it is then refused.
    found = []
    n = len(text)

    def scan(i, kind):
        depth, pending = 0, []
        while i < n:
            c = text[i]
            if c == "\\" and kind != "body":
                i += 2
                continue
            if (kind == "tick" and c == "`") or (kind == "dq" and c == '"'):
                return i + 1
            if kind == "paren":
                if c == "(":
                    depth += 1
                elif c == ")":
                    if depth == 0:
                        return i + 1
                    depth -= 1
            if c == "'" and kind in ("top", "paren", "tick"):
                j = text.find("'", i + 1)
                if j < 0:
                    raise ValueError("quote")
                i = j + 1
                continue
            if c == '"' and kind != "body":
                i = scan(i + 1, "dq")
                continue
            if c == "`" and kind != "tick":
                j = scan(i + 1, "tick")
                found.append((i, j, text[i + 1:j - 1]))
                i = j
                continue
            if text.startswith("$((", i):
                j = text.find("))", i + 3)
                if j < 0:
                    raise ValueError("arithmetic")
                i = j + 2
                continue
            if text.startswith("$(", i):
                j = scan(i + 2, "paren")
                found.append((i, j, text[i + 2:j - 1]))
                i = j
                continue
            if kind in ("top", "paren"):
                if c == "#" and (i == 0 or text[i - 1] in " \t\n;&|()"):
                    j = text.find("\n", i)
                    i = n if j < 0 else j
                    continue
                if text.startswith("<<", i) and not text.startswith("<<<", i):
                    m = HEREDOC_OPEN.match(text, i)
                    if not m:
                        raise ValueError("heredoc")
                    pending.append((m.group(4), m.group(1) == "-", not (m.group(2) or m.group(3))))
                    i = m.end()
                    continue
                if c == "\n" and pending:
                    i += 1
                    for delim, strip, unquoted in pending:
                        start = i
                        while i < n:
                            nl = text.find("\n", i)
                            stop = n if nl < 0 else nl + 1
                            line = text[i:stop].rstrip("\n")
                            if (line.lstrip("\t") if strip else line) == delim:
                                break
                            i = stop
                        if unquoted:
                            body = substitutions(text[start:i], "body")
                            if body is None:
                                raise ValueError("body")
                            found.extend((a + start, b + start, inner) for a, b, inner in body)
                        nl = text.find("\n", i)
                        i = n if nl < 0 else nl + 1
                    pending = []
                    continue
            i += 1
        if kind in ("top", "body"):
            return n
        raise ValueError("unclosed")

    try:
        scan(0, mode)
    except (ValueError, RecursionError):
        return None
    return found


def pipe_data(parts, variables):
    # The text a pipeline hands its last command: echo or printf of words, through base64 -d or cat. None when it cannot be read.
    text = None
    for part in parts:
        name, index = first_command(part)
        args = part[index + 1:]
        if text is None:
            if name not in {"echo", "printf"}:
                return None
            args = [a for a in args if not re.fullmatch(r"-[neE]+", a)]
            if name == "printf" and args and args[0] in {"%s", "%s\\n", "%b", "%b\\n"}:
                args = args[1:]
            pieces = [known(a, variables) for a in args]
            if any(p is None for p in pieces):
                return None
            text = " ".join(pieces).replace("\\n", "\n")
        elif name == "base64" and any(a in {"-d", "-D", "--decode"} for a in args):
            try:
                text = base64.b64decode("".join(text.split()), validate=True).decode("utf-8", "replace")
            except ValueError:
                return None
        elif name in {"cat", "tee"} and not [a for a in args if not a.startswith("-")]:
            continue
        else:
            return None
    return text


def classify(value, depth=0, variables=None, nested=True):
    if depth > 2:
        return "command nesting exceeds the safe inspection limit"
    variables = {} if variables is None else variables
    flat = value
    if nested:
        # a quoted substitution is one token to shlex, so each one is read on its own; a text that cannot be scanned is refused
        found = substitutions(value)
        if found is None:
            return UNPARSED
        for _, _, text in found:
            masked = mask_quoted_heredocs(text, True)  # the body of a heredoc inside a substitution is data for its reader; its own substitutions are in `found`
            reason = classify(text if masked is None else masked, depth + 1, variables, False)
            if reason:
                return reason
        # the outermost ones become one placeholder word each in the text the segments are read from
        pieces, last = [], 0
        for start, end, text in sorted(found):
            if start >= last:
                SUBSTITUTED[len(SUBSTITUTED)] = text
                pieces.append(value[last:start] + "__LOKI_SUBST_%d__" % (len(SUBSTITUTED) - 1))
                last = end
        flat = "".join(pieces) + value[last:]
    try:
        tokens = words(flat)
    except ValueError:
        return UNPARSED
    if stash_guard and stash_substitution.search(value):
        return STASH_REASON

    segments, segment, separator = [], [], ""
    for token in tokens:
        if re.fullmatch(r"[;&|()]+", token):
            if segment:
                segments.append((segment, separator))
                segment = []
            separator = token
        else:
            segment.append(token)
    if segment:
        segments.append((segment, separator))

    pipeline = []
    for part, separator in segments:
        pipeline = pipeline + [part] if separator in ("|", "|&") else [part]
        reason = segment_reason(part, depth, variables, pipeline[:-1])
        if reason:
            return reason
        assigned(part, variables)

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


def segment_reason(part, depth, variables, fed):
    # One command (its words, with the pipeline that feeds it) read through its wrappers; a refusal reason or "".
    for _ in range(8):
        name, index = first_command(part)
        if name == "__uninspectable_wrapper__":
            return "command wrapper cannot be inspected safely"
        if not DYNAMIC_NAME.match(name):
            break
        text = expand(part[index], variables)
        if text == UNKNOWN:
            return ""  # a variable that holds the output of a substitution: the commands inside it were checked on their own
        if text is None:
            return UNREADABLE_NAME
        part = part[:index] + text.split() + part[index + 1:]
    else:
        return UNREADABLE_NAME
    if name in blocked:
        return blocked[name]
    if stash_guard and git_stash(part):
        return STASH_REASON

    args = part[index + 1:]
    if name in shells:
        for pos, arg in enumerate(args[:-1]):
            if arg.startswith("-") and "c" in arg:
                nested = classify(args[pos + 1], depth + 1, variables)
                if nested:
                    return nested
        if not any(arg.startswith("-") and "c" in arg for arg in args):
            # a shell that reads its script from stdin: a here-string, or the pipeline that feeds it
            script, pos, files = None, 0, False
            while pos < len(args):
                arg = args[pos]
                redirect = redirect_word.match(arg)
                if arg == "<<<" and pos + 1 < len(args):
                    script = known(args[pos + 1], variables)
                    if script is None:
                        return UNREADABLE_PIPE
                    pos += 2
                elif redirect:
                    pos += 1 if redirect.group(1) else 2
                else:
                    files = files or not arg.startswith("-")
                    pos += 1
            if script is None and fed and not files:
                script = pipe_data(fed, variables)
                if script is None:
                    return UNREADABLE_PIPE
            if script is not None and not files:
                nested = classify(script, depth + 1, variables)
                if nested:
                    return nested

    if name == "eval":
        texts = [known(arg, variables) for arg in args]
        if any(t is None for t in texts):
            return UNREADABLE_NAME
        nested = classify(" ".join(texts), depth + 1, variables)
        if nested:
            return nested

    if name == "xargs":
        pos = 0
        while pos < len(args) and args[pos].startswith("-"):
            pos += 2 if args[pos] in xargs_value_options else 1
        if pos < len(args):
            nested = segment_reason(args[pos:], depth, variables, [])
            if nested:
                return nested

    if name == "find":
        for pos, arg in enumerate(args[:-1]):
            if arg in {"-exec", "-execdir", "-ok", "-okdir"}:
                nested = segment_reason(args[pos + 1:], depth, variables, [])
                if nested:
                    return nested

    if name in {"bunx", "npx"} and args:
        target = basename(next((arg for arg in args if not arg.startswith("-")), ""))
        if target in blocked:
            return blocked[target]
    if name in {"npm", "pnpm", "yarn"} and args and args[0] in {"exec", "x"}:
        target = basename(next((arg for arg in args[1:] if not arg.startswith("-")), ""))
        if target in blocked:
            return blocked[target]

    if name == "brew" and args and args[0] == "services":
        return "host service control"
    if name in {"nc", "ncat", "netcat"} and any(arg == "-l" or arg.startswith("-l") for arg in args):
        return "host port listener"
    if name == "socat" and any("LISTEN:" in arg.upper() for arg in args):
        return "host port listener"
    return ""


# Q1 HEREDOC-MASK: the body of a heredoc whose delimiter is quoted (<<'EOF', <<"EOF", <<-'EOF') is data: bash
# expands nothing in it. Tokenizing it made a file write whose body holds one apostrophe or one double quote
# unparseable, and the guard refused it ("command text could not be parsed safely"). The masker drops such a body
# (and its terminator line) only when the body cannot become a command: the command reading it is not a shell,
# eval, source, ., exec, xargs, ssh or coproc, not a compound command or a variable-loading builtin (while read,
# mapfile: a later use of the variable would run it), its output is not piped on, and no command line names one of those words.
# Any other reader (cat, tee, an interpreter such as python3 - or node -) takes the body as data for itself; the
# guard has never inspected what an interpreter does with its own program text. Every command line
# and every unquoted body (which expands $(...)) is kept and checked as before. It works on the
# command as the tool sent it, before continuations are joined: inside a quoted body a backslash-newline is
# literal, so a joined copy would end the body at a different line than bash does. On anything it does not model
# (an unclosed quote, a backtick, $(, ((, <( or >( on a command line, another delimiter form, a body with no
# terminator line) it gives up and the command is classified exactly as before.
QUOTED_HEREDOC = re.compile(r"<<(-?)[ \t]*(['\"])([A-Za-z_][A-Za-z0-9_]*)\2(?=[\s;&|()<>]|$)")
UNQUOTED_HEREDOC = re.compile(r"<<(-?)[ \t]*([A-Za-z_][A-Za-z0-9_]*)(?=[\s;&|()<>]|$)")
NOT_DATA_READERS = {"bash", "dash", "ksh", "sh", "zsh", "eval", "source", ".", "exec", "xargs", "ssh", "coproc",
                    "read", "mapfile", "readarray", "builtin", "for", "case", "select", "function", "done", "fi", "esac", "}"} | shell_keywords
PLAIN_COMMAND = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.+-]*$")
RUNS_TEXT = re.compile(r"(?:^|[\s;&|()/])(?:bash|sh|zsh|dash|ksh|eval|source|exec|xargs|ssh|coproc)(?=$|[\s;&|()])|(?:^|[\s;&|()])\.(?=[ \t])")


def mask_quoted_heredocs(raw, unquoted_data=False):
    n, i, out, pending = len(raw), 0, [], []
    seg_start, no_pipe = 0, False
    while i < n:
        c = raw[i]
        if c == "\\":
            out.append(raw[i:i + 2])
            i += 2
            continue
        if c == "`" or raw.startswith(("$(", "((", "<(", ">("), i):
            return None
        if c == "'":
            j = raw.find("'", i + 1)
            if j < 0:
                return None
            out.append(raw[i:j + 1])
            i = j + 1
            continue
        if c == '"':
            j = i + 1
            while j < n and raw[j] != '"':
                if raw[j] == "`" or raw.startswith("$(", j):
                    return None
                j += 2 if raw[j] == "\\" else 1
            if j >= n:
                return None
            out.append(raw[i:j + 1])
            i = j + 1
            continue
        if c == "#" and (i == 0 or raw[i - 1] in " \t\n;&|()<>"):
            j = raw.find("\n", i)
            j = n if j < 0 else j
            out.append(raw[i:j])
            i = j
            continue
        if raw.startswith("<<<", i):
            out.append("<<<")
            i += 3
            continue
        if raw.startswith("<<", i):
            m = QUOTED_HEREDOC.match(raw, i)
            delim, keep = (m.group(3), False) if m else (None, not unquoted_data)
            if not m:
                m = UNQUOTED_HEREDOC.match(raw, i)
                if not m:
                    return None
                delim = m.group(2)
            if not keep:
                try:
                    head = words(raw[seg_start:i])
                except ValueError:
                    return None
                reader = first_command(head)[0] if head else ""
                if not PLAIN_COMMAND.match(reader) or reader in NOT_DATA_READERS:
                    return None
                no_pipe = True
            pending.append((delim, m.group(1) == "-", keep))
            out.append(m.group(0))
            i = m.end()
            continue
        if c in ";&|()\n":
            if c == "|" and no_pipe and not raw.startswith("||", i):
                return None
            if c == "|" and raw.startswith("||", i):
                out.append("||")
                i += 2
                seg_start, no_pipe = i, False
                continue
            seg_start, no_pipe = i + 1, False
        out.append(c)
        i += 1
        if c == "\n" and pending:
            for delim, strip, keep in pending:
                while True:
                    if i >= n:
                        return None
                    nl = raw.find("\n", i)
                    stop = n if nl < 0 else nl + 1
                    line = raw[i:stop].rstrip("\n")
                    if keep:
                        out.append(raw[i:stop])
                    i = stop
                    if (line.lstrip("\t") if strip else line) == delim:
                        break
            pending = []
            seg_start = i
    if pending:
        return None
    masked = "".join(out)
    return None if RUNS_TEXT.search(masked) else masked


def to_classify():
    try:
        import json
        raw = (json.loads(os.environ.get("_LOKI_GUARD_INPUT", "")).get("tool_input") or {}).get("command")
    except Exception:
        return command
    masked = mask_quoted_heredocs(raw.replace("\0", "")) if isinstance(raw, str) else None  # bash drops NUL bytes from $COMMAND; so does this copy
    if masked is None:
        return command
    return re.sub(r"(?<!\\)((?:\\\\)*)\\\r?\n", r"\1", masked)  # the continuation join the input step applies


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
reason = None if credential else classify(to_classify())
if credential:
    print("LOKI_HOST_GUARD: refusing a command that names " + credential + ": a Loki session never reads the receipt signing key, the Hub token or the user's credential stores.")
elif reason == STASH_REASON:
    print("LOKI_STASH_GUARD: git stash is refused in a Loki session: a session that is stopped between the stash and the pop leaves its whole change outside the work tree, and the run then delivers nothing. To see the code without your change use git diff, git show HEAD:<file>, or a temporary copy of the file under $TMPDIR.")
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
_POLICY_PATH='\.loki/polic(y|ies)'
_POLICY_APPROVE="loki[[:space:]]+[\"']?policy[\"']?[[:space:]]+[\"']?approve|check\\.js[\"']?[[:space:]]+[\"']?--approve"
# What only a person may do in the production release (loki-ts/src/ship/cli.ts, commands/app_proof.ts accept): the command itself refuses inside a session, and that refusal reads a
# variable a session could unset, so the command is refused here too. Looking (environments, holds, history) stays allowed.
_PERSON_ONLY="((loki|cli\\.ts|loki\\.js)[\"']?[[:space:]]+[\"']?deploy|internal[\"']?[[:space:]]+[\"']?ship)[\"']?[[:space:]]+[\"']?(to|yes|approve|accept|secrets|database|rollback|incident|down)([\"'[:space:]]|$)|app-proof[\"']?[[:space:]]+[\"']?accept([\"'[:space:]]|$)|(policy|internal[\"']?[[:space:]]+[\"']?merge-policy)[\"']?[[:space:]]+[\"']?(allow|none)([\"'[:space:]]|$)"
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
