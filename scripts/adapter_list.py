#!/usr/bin/env python3
"""The agents Loki may name in release text, read from the conformance result files (#919).

One result file per adapter in conformance/results/<name>.json:
  {"adapter": "<name as shown>", "listed": "full" | "limited" | "none", "missing": ["<capability>", ...]}
Only "full" and "limited" adapters are named anywhere. No file, or a file that says "none", names nothing, so a text can never promise an
agent that has no passing result. release.yml (Homebrew formula) and scripts/generate-stale-zero.sh (the README install block) both call this.

  adapter_list.py list                          one "<name>\\t<listed>\\t<missing, comma separated>" line per named adapter
  adapter_list.py readme                        the README block
  adapter_list.py formula VERSION SHA256        the Homebrew formula (scripts/homebrew-formula.rb.tpl rendered)
Options: --root DIR reads DIR/conformance/results and DIR/scripts/homebrew-formula.rb.tpl (default: the repository of this script).
"""
import json
import os
import sys

LISTED = ("full", "limited")


def results(root):
    d = os.path.join(root, "conformance", "results")
    rows = []
    if os.path.isdir(d):
        for f in sorted(os.listdir(d)):
            if not f.endswith(".json"):
                continue
            try:
                r = json.load(open(os.path.join(d, f), encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if isinstance(r, dict) and isinstance(r.get("adapter"), str) and r.get("listed") in LISTED:
                miss = r.get("missing") if isinstance(r.get("missing"), list) else []
                rows.append({"adapter": r["adapter"], "listed": r["listed"], "missing": [str(m) for m in miss]})
    return rows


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
        if r["listed"] == "full":
            out.append("%s: full." % r["adapter"])
        else:
            out.append("%s: limited%s." % (r["adapter"], " (missing: " + ", ".join(r["missing"]) + ")" if r["missing"] else ""))
    return out


def readme(rows):
    head = "Agents that passed the conformance suite, and only these: " if rows else ""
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
    elif cmd == "formula" and len(args) == 3:
        sys.stdout.write(formula(root, args[1], args[2], rows))
    else:
        sys.stderr.write(__doc__)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
