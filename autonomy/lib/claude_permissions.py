"""P12-26b: Python entry to the shared Claude permission policy.

New file: the python launch sites (dashboard, magic) need the same argv as the
bash and TS routes; this is a thin caller of src/policies/claude_permissions.js
(the single compiler), not a second implementation. LOKI_PERMISSION_POLICY=legacy returns
the legacy flag byte-identically; unset resolves to compiled only when an operator
claude_permissions policy exists (asked of the same js helper), else legacy (C-C2).
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

_FAIL_CLOSED = ["--permission-mode", "plan"]
_unknown_warned = False


def _has_operator_policy(node: str | None, helper: Path, env: dict) -> bool:
    if node is None or not helper.is_file():
        return False
    try:
        done = subprocess.run([node, str(helper), "--has-operator-policy"], capture_output=True,
                              text=True, timeout=30, env=dict(env), check=False)
    except (OSError, subprocess.SubprocessError):
        return False
    return done.stdout.strip() == "1"


def _legacy_argv(env: dict) -> list:
    """Legacy bypass flag plus the default web/credential deny rules (w2-07), from the same js helper.

    An unusable compiler fails closed to plan with a warning, like compiled mode and the TS route.
    """
    helper = Path(__file__).resolve().parents[2] / "src" / "policies" / "claude_permissions.js"
    node = shutil.which("node")
    if node is None or not helper.is_file():
        print("[loki] WARNING: legacy permission policy: compiler unavailable; using most restrictive mode (plan)", file=sys.stderr)
        return list(_FAIL_CLOSED)
    try:
        done = subprocess.run([node, str(helper), "--legacy-args"], capture_output=True, text=True,
                              timeout=30, env=dict(env), check=False)
    except (OSError, subprocess.SubprocessError):
        return list(_FAIL_CLOSED)
    if done.stderr:
        sys.stderr.write(done.stderr)
    args = [a for a in done.stdout.split("\n") if a]
    return args if done.returncode == 0 and args else list(_FAIL_CLOSED)


def claude_permission_argv(project_dir: str | None = None, env: dict | None = None) -> list:
    env = os.environ if env is None else env
    mode = env.get("LOKI_PERMISSION_POLICY", "")
    if mode == "legacy":
        return _legacy_argv(env)
    global _unknown_warned
    helper = Path(__file__).resolve().parents[2] / "src" / "policies" / "claude_permissions.js"
    node = shutil.which("node")
    if mode == "" and not _has_operator_policy(node, helper, env):
        return _legacy_argv(env)
    if mode not in ("", "compiled") and not _unknown_warned:
        _unknown_warned = True
        print(f"[loki] WARNING: LOKI_PERMISSION_POLICY={mode}: unknown value; using compiled", file=sys.stderr)
    if node is None or not helper.is_file():
        print("[loki] WARNING: compiled permission policy: compiler unavailable; using most restrictive mode (plan)", file=sys.stderr)
        return list(_FAIL_CLOSED)
    target = project_dir or env.get("LOKI_PROJECT_DIR") or os.getcwd()
    try:
        done = subprocess.run([node, str(helper), str(target)], capture_output=True, text=True,
                              timeout=30, env=dict(env), check=False)
    except (OSError, subprocess.SubprocessError):
        return list(_FAIL_CLOSED)
    if done.stderr:
        sys.stderr.write(done.stderr)
    args = [a for a in done.stdout.split("\n") if a]
    if done.returncode != 0 or not args:
        return list(_FAIL_CLOSED)
    return args


def model_call(argv: list) -> list:
    """The command that starts a model program from Python: every text in `argv` is masked on the way (#741,
    loki-ts/src/runner/sdk_invoker.ts modelCall). argv[0] is claude or opencode, by name or by path."""
    return ["bash", str(Path(__file__).resolve().with_name("bun-entry.sh")), "internal", "model-call", *argv]


def run_model(cmd: list, timeout: float, cwd: str | None = None) -> subprocess.CompletedProcess:
    """Runs a model_call command and returns what it said. When the time is up the command is asked to stop first: it passes
    that on to the model program, which a plain kill of the command would leave running, and paid for."""
    p = subprocess.Popen(cmd, cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        out, err = p.communicate(timeout=timeout)
    except BaseException:
        p.terminate()
        try:
            p.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            p.kill()
        raise
    return subprocess.CompletedProcess(cmd, p.returncode, out, err)


def claude_child_call(role: str, prompt: str, project_dir: str | None = None) -> tuple:
    """#668: the argv and prompt for a child `claude -p` call from Python (magic, the wiki).

    Runs loki_child_call_argv from autonomy/lib/claude-flags.sh, the one bash route: the lean child flags
    with the user source only, and the repository's instruction files at the front of the prompt when the
    project source is dropped. Returns ([], prompt) when bash or the helper is unavailable (a vendored copy
    without autonomy/), so the call keeps its old argv.
    """
    lib = Path(__file__).resolve().with_name("claude-flags.sh")
    bash = shutil.which("bash")
    if bash is None or not lib.is_file():
        return [], prompt
    script = ('. "$1" >/dev/null 2>&1 || exit 3; __A=(); __P="$(cat; printf x)"; __P="${__P%x}"; '
              'loki_child_call_argv __A __P "$2" "$3"; '
              '[ "${#__A[@]}" -gt 0 ] && printf "%s\\0" "${__A[@]}"; printf "\\036%s" "$__P"')
    try:
        done = subprocess.run([bash, "-c", script, "_", str(lib), role, project_dir or os.getcwd()],
                              input=prompt, capture_output=True, text=True, timeout=60,
                              cwd=project_dir or None, check=False)
    except (OSError, subprocess.SubprocessError):
        return [], prompt
    out = done.stdout
    if done.returncode != 0 or "\036" not in out:
        return [], prompt
    head, _, new_prompt = out.partition("\036")  # flags never hold the separator; the prompt may
    return [a for a in head.split("\0") if a], new_prompt
