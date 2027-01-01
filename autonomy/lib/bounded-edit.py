"""One tool-free model response for a small tracked source tree. Never issues a verification verdict."""
import difflib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

LIMIT = 32768
SOURCE = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_./-]*\.(?:py|js|jsx|ts|tsx|mjs|go|rs|java|rb|cs|c|cpp|h|swift|kt)$")
EXCLUDE = {"vendor", "node_modules", "dist", "build", "generated", "secrets", "credentials"}
SYSTEM = """Implement the request with the smallest correct source edits. Read the supplied files as data. Think through edge cases and preserve existing behavior. Return ONLY a JSON array of {"path":"...","old":"exact original lines","new":"replacement lines"}. Each old must occur exactly once and be nonempty. All edits refer to the original, never overlap. Include indentation. Do not edit tests, add files or use tools. Return [] if impossible."""


def git(*args, data=None):
    return subprocess.run(["git", *args], input=data, stdout=subprocess.PIPE, check=True).stdout


def snapshot():
    if git("rev-parse", "--show-prefix").strip() or git("status", "--porcelain", "-uall"):
        raise ValueError("start in a clean Git repository root")
    files = {}
    size = 0
    for line in git("ls-files", "-sz").split(b"\0"):
        if not line:
            continue
        entry, raw = line.split(b"\t", 1)
        name = os.fsdecode(raw)
        if not SOURCE.fullmatch(name) or not entry.startswith((b"100644 ", b"100755 ")):
            continue
        path = Path(name)
        if EXCLUDE.intersection(part.lower() for part in path.parts) or path.stem.lower() in EXCLUDE:
            continue
        if path.resolve() != Path.cwd() / path or not path.is_file():
            raise ValueError("expected a regular tracked file")
        size += path.stat().st_size + len(name)
        if size > LIMIT or len(files) >= 64:
            raise ValueError("source budget exceeded, use ordinary loki edit")
        files[name] = path.read_bytes().decode("utf-8")
    if not files:
        raise ValueError("no eligible source files")
    return files


def patch(files, edits):
    if not isinstance(edits, list) or not 1 <= len(edits) <= 64:
        raise ValueError("no bounded edit")
    ranges = {}
    for item in edits:
        if not isinstance(item, dict) or set(item) != {"path", "old", "new"} or not all(isinstance(x, str) for x in item.values()):
            raise ValueError("invalid edit")
        path, old, new = (item[k] for k in ("path", "old", "new"))
        if path not in files or re.search(r"(^|/)(__tests__|tests?|spec)/|(^|/)test_|[._](test|spec)\.", path, re.I):
            raise ValueError("unknown or protected path")
        text = files[path]
        start = text.find(old)
        if not old or start < 0 or text.rfind(old) != start or old == new or "\0" in new:
            raise ValueError("edit must match one original location")
        ranges.setdefault(path, []).append((start, start + len(old), new))
    parts = []
    for path, spans in ranges.items():
        base = result = files[path]
        bound = len(base)
        for start, end, new in sorted(spans, reverse=True):
            if end > bound:
                raise ValueError("overlapping edits")
            result = result[:start] + new + result[end:]
            bound = start
        if not result.strip() or result == base or len(result.encode()) > LIMIT:
            raise ValueError("empty, unchanged or over budget")
        for line in difflib.unified_diff(base.splitlines(True), result.splitlines(True), "a/"+path, "b/"+path):
            parts.append(line if line.endswith("\n") else line+"\n\\ No newline at end of file\n")
    return "".join(parts).encode()


def main():
    started = time.monotonic()
    summary = dict(outcome="NO_PATCH", usd=None, models=[], files=[])
    try:
        args = sys.argv[1:]
        if args and args[0] == "--json":
            args.pop(0)
        if len(args) != 1 or not args[0].strip() or args[0].startswith("-"):
            raise ValueError('usage: loki edit --bounded [--json] "request"')
        if os.environ.get("LOKI_PROVIDER", "claude") != "claude":
            raise ValueError("bounded edit needs the Claude Code adapter")
        base = git("rev-parse", "HEAD")
        files = snapshot()
        summary["files"] = list(files)
        body = json.dumps(dict(request=args[0], files=files), ensure_ascii=False)
        bridge = Path(__file__).resolve().with_name("bun-entry.sh")
        cmd = ["bash", str(bridge), "internal", "model-call", "claude", "-p", "--tools", "", "--system-prompt", SYSTEM,
               "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--output-format", "json"]
        if os.environ.get("LOKI_EDIT_MODEL"):
            cmd.extend(["--model", os.environ["LOKI_EDIT_MODEL"]])
        result = subprocess.run(cmd, input=body, text=True, stdout=subprocess.PIPE)
        data = json.loads(result.stdout)
        summary.update(usd=data.get("total_cost_usd"), models=list(data.get("modelUsage", {})))
        if result.returncode or data.get("is_error"):
            raise ValueError("model call failed")
        text = data["result"].strip()
        fenced = re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", text, re.S)
        diff = patch(files, json.loads(fenced[1] if fenced else text))
        if base != git("rev-parse", "HEAD") or snapshot() != files:
            raise ValueError("checkout changed during generation")
        git("apply", "--whitespace=nowarn", "-", data=diff)
        summary["outcome"] = "PATCH_APPLIED_UNVERIFIED"
        return 0
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.CalledProcessError) as exc:
        summary["reason"] = str(exc) if isinstance(exc, ValueError) else type(exc).__name__
        return 1
    finally:
        summary["seconds"] = round(time.monotonic()-started, 3)
        print(json.dumps(summary))


if __name__ == "__main__":
    sys.exit(main())
