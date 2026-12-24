#!/usr/bin/env python3
"""The agents Loki may name in release text, read from the conformance result files (#919).

One result file per adapter and agent version, providers/conformance/<adapter>-<agent version>.json, written by loki-ts/scripts/conformance.ts:
  {"adapter": "<name>", "model": "<model>", "listed": "full" | "limited" | "none", "missing": ["<capability>", ...]}
The version read is the one Loki pins (agent_pins in providers/model_catalog.json), so an old result never speaks for a new agent. An adapter is named only when its file says "full" or "limited" and shows at least one case with "result": "passed", so a text can never
promise an agent that passed nothing. release.yml (Homebrew formula), scripts/generate-stale-zero.sh (docs/coding-agents.md, README.md) and scripts/release-notes.sh call this.

  adapter_list.py list                          one "<name>\\t<listed>\\t<missing, comma separated>" line per named adapter
  adapter_list.py readme                        the block of docs/coding-agents.md
  adapter_list.py formula VERSION SHA256        the Homebrew formula (scripts/homebrew-formula.rb.tpl rendered)
  adapter_list.py unlisted                      one "<name>\\t<result file, or no result file>" line per pinned adapter that is not named
  adapter_list.py install                       the install block of README.md
Options: --root DIR reads DIR/providers and DIR/scripts/homebrew-formula.rb.tpl (default: the repository of this script).
"""
import json
import os
import sys

LISTED = ("full", "limited")
SHOWN = {"claude-cli": "Claude Code", "claude-sdk": "the Claude Agent SDK", "loki": "Loki's own loop"}


def pins(root):
    try:
        cat = json.load(open(os.path.join(root, "providers", "model_catalog.json"), encoding="utf-8"))
        rows = [p.get("agent_pins") or {} for p in cat["providers"].values()]
    except (OSError, ValueError, KeyError, AttributeError):
        return {}
    return {k: v for r in rows for k, v in r.items() if not k.startswith("_") and isinstance(v, str)}


def results(root):
    rows = []
    for name, version in pins(root).items():
        try:
            r = json.load(open(os.path.join(root, "providers", "conformance", "%s-%s.json" % (name, version)), encoding="utf-8"))
        except (OSError, ValueError):
            continue
        cases = r.get("cases") if isinstance(r, dict) else None
        passed = isinstance(cases, dict) and any(isinstance(c, dict) and c.get("result") == "passed" for c in cases.values())
        if passed and r.get("adapter") == name and r.get("listed") in LISTED:
            miss = r.get("missing") if isinstance(r.get("missing"), list) else []
            rows.append({"adapter": SHOWN.get(name, name), "listed": r["listed"], "missing": [str(m) for m in miss], "standin": r.get("model") == "stand-in"})
    return rows


def unlisted(root, rows):
    named = {r["adapter"] for r in rows}
    out = []
    for name, version in pins(root).items():
        if SHOWN.get(name, name) not in named:
            f = "%s-%s.json" % (name, version)
            have = os.path.isfile(os.path.join(root, "providers", "conformance", f))
            out.append("%s\t%s" % (SHOWN.get(name, name), f if have else "no result file"))
    return out


def install(rows):
    block = "```bash\nnpm install -g loki-mode\n```"
    if not rows:
        return block
    return block + "\n\nWorks with %s." % join_names([r["adapter"] for r in rows])


def join_names(names):
    if not names:
        return ""
    if len(names) == 1:
        return names[0]
    return ", ".join(names[:-1]) + " and " + names[-1]


def desc(rows):
    base = "Autonomous coding agent platform CLI"
    return base + (" for " + join_names([r["adapter"] for r in rows]) if rows else "")


def lines(rows):
    if not rows:
        return ["No agent is listed yet. An agent is named here only after it passes the conformance suite."]
    out = []
    for r in rows:
        name, on = r["adapter"][0].upper() + r["adapter"][1:] if r["adapter"].startswith("the ") else r["adapter"], ", on a stand-in model" if r["standin"] else ""
        if r["listed"] == "full":
            out.append("%s: full%s." % (name, on))
        else:
            out.append("%s: limited%s%s." % (name, on, " (missing: " + ", ".join(r["missing"]) + ")" if r["missing"] else ""))
    return out


def readme(rows):
    head = "Agents put through the conformance suite, and only these: " if rows else ""
    if not rows:
        return lines(rows)[0]
    return head + " ".join(lines(rows))


def formula(root, version, sha, rows):
    tpl = open(os.path.join(root, "scripts", "homebrew-formula.rb.tpl"), encoding="utf-8").read()
    caveat = "\n".join("      " + l for l in lines(rows))
    return (tpl.replace("DESC_PLACEHOLDER", desc(rows)).replace("CAVEATS_PLACEHOLDER", caveat)
            .replace("VERSION_PLACEHOLDER", version).replace("SHA256_PLACEHOLDER", sha))


def main(argv):
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    args = list(argv)
    if "--root" in args:
        i = args.index("--root")
        root = args[i + 1]
        del args[i:i + 2]
    cmd = args[0] if args else ""
    rows = results(root)
    if cmd == "list":
        for r in rows:
            print("%s\t%s\t%s" % (r["adapter"], r["listed"], ",".join(r["missing"])))
    elif cmd == "readme":
        print(readme(rows))
    elif cmd == "install":
        print(install(rows))
    elif cmd == "unlisted":
        if not pins(root):
            sys.stderr.write("adapter_list: no agent pin could be read from providers/model_catalog.json\n")
            return 1
        for line in unlisted(root, rows):
            print(line)
    elif cmd == "formula" and len(args) == 3:
        sys.stdout.write(formula(root, args[1], args[2], rows))
    else:
        sys.stderr.write(__doc__)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
