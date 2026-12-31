"""wiki_llm.py -- stub-aware LLM invocation + citation validation for R5 wiki.

Keeps every paid-call and grounding-guarantee concern in one place so the
generator and the ask script behave identically.

LLM stub contract (CI-safe, zero paid calls in tests):
  LOKI_WIKI_LLM_STUB unset       -> call the real provider (claude)
                                    with the text masked on the way (model_call); if no
                                    provider is on PATH, return None (callers then
                                    fall back to extractive/template output).
  LOKI_WIKI_LLM_STUB=<file path> -> read the completion from that file.
  LOKI_WIKI_LLM_STUB=<other>     -> use the value literally as the completion.

No third-party dependencies.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
from pathlib import Path


def _claude_command(role, prompt):
    """The claude call for a role, its text masked on the way out (claude_permissions.model_call)."""
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    try:
        from claude_permissions import claude_child_call, model_call
    finally:
        sys.path.pop(0)
    flags, prompt = claude_child_call(role, prompt, os.getcwd())
    return model_call(["claude", "-p", *flags, prompt])


def invoke_llm(prompt, timeout=120, lean=False):
    """Return the LLM completion string, or None if unavailable.

    Honors LOKI_WIKI_LLM_STUB for CI. Otherwise shells out to the configured
    provider. Every claude call loads
    the user source only (#668); lean=True also gives it no tools.
    """
    stub = os.environ.get("LOKI_WIKI_LLM_STUB")
    if stub is not None:
        # A path to a file with the canned completion, else the literal value.
        if os.path.sep in stub or stub.endswith(".txt"):
            p = Path(stub)
            if p.is_file():
                try:
                    return p.read_text(encoding="utf-8", errors="replace")
                except OSError:
                    return ""
        return stub

    provider = os.environ.get("LOKI_PROVIDER", "claude")
    state_provider = Path(".loki/state/provider")
    if state_provider.is_file():
        try:
            provider = state_provider.read_text().strip() or provider
        except OSError:
            pass

    # Resolve a timeout wrapper if present (matches the bash docs helper).
    timeout_cmd = None
    for cand in ("timeout", "gtimeout"):
        if _which(cand):
            timeout_cmd = cand
            break

    if provider != "claude" or not _which("claude"):
        return None
    # #668: user source only, the repository's instruction files leading the prompt (claude-flags.sh through
    # claude_permissions.claude_child_call). lean=True is the text-only role (no tools); otherwise tools stay.
    base = _claude_command("wiki" if lean else "ask", prompt)
    cmd = ([timeout_cmd, str(timeout)] + base) if timeout_cmd else base
    try:
        from claude_permissions import run_model  # loaded by _claude_command
        out = run_model(cmd, timeout + 10)
    except (OSError, subprocess.SubprocessError):
        return None
    if out.returncode != 0:
        return None
    return out.stdout


def _which(name):
    for d in os.environ.get("PATH", "").split(os.pathsep):
        cand = os.path.join(d, name)
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return None


_CITE_RE = re.compile(r"\[(\d+)\]")
# Fenced blocks and inline code: "[1]" there is code, not a citation.
_CODE_RE = re.compile(
    r"^[ \t]*(?:(`{3,})[^`\n]*|(~{3,})[^\n]*)$[\s\S]*?(?:^[ \t]*(?:\1`*|\2~*)[ \t]*$|\Z)"
    r"|(?<!`)(`+)(?!`)[^\n]*?(?<!`)\3(?!`)",
    re.M)


def map_and_validate_citations(answer_text, chunks, root):
    """Map [n] indices in answer_text to real {file,line} citations.

    chunks: the numbered chunk list shown to the LLM. chunks[n-1] is the chunk
    referenced by [n] (1-based). A citation is kept only if:
      - the index is in range (it references a chunk we actually supplied), and
      - the file exists on disk AND start_line <= file length.
    This makes a fabricated citation structurally impossible to survive.

    Returns (clean_text, citations) where citations is a de-duplicated list of
    {"file": rel, "line": int} in first-appearance order, and clean_text has the
    [n] markers rewritten to [file:line] for human-readable output.
    """
    root = Path(root)
    citations = []
    seen = set()

    def _resolve(idx):
        if idx < 1 or idx > len(chunks):
            return None
        ch = chunks[idx - 1]
        rel = ch.get("file")
        line = int(ch.get("start_line", 1))
        abs_path = root / rel
        try:
            if not abs_path.is_file():
                return None
            with open(abs_path, "r", encoding="utf-8", errors="replace") as f:
                nlines = sum(1 for _ in f)
        except OSError:
            return None
        if line < 1 or line > max(nlines, 1):
            return None
        return {"file": rel, "line": line}

    def _sub(m):
        idx = int(m.group(1))
        cite = _resolve(idx)
        if cite is None:
            return ""  # drop a bogus/non-resolving citation marker
        key = (cite["file"], cite["line"])
        if key not in seen:
            seen.add(key)
            citations.append(cite)
        return "[%s:%d]" % (cite["file"], cite["line"])

    code = []

    def _hold(m):
        code.append(m.group(0))
        return "\0%d\0" % (len(code) - 1)

    clean = _CODE_RE.sub(_hold, (answer_text or "").replace("\0", ""))
    clean = _CITE_RE.sub(_sub, clean)
    # Collapse double spaces left by dropped markers; indentation stays.
    clean = re.sub(r"(?<=\S)[ \t]{2,}", " ", clean)
    clean = re.sub("\0(\\d+)\0", lambda m: code[int(m.group(1))], clean)
    return clean, citations
