#!/usr/bin/env python3
"""Sources for set v2 (GitHub issue 940): merged pull requests no checker model can have seen, read from the GitHub API.

New file because custody.py never touches the network: it cuts and seals what is already on disk. Reads only, through the signed-in `gh`.

  collect.py repos --candidates CANDIDATES-V2.json [--write]       each repository's licence, main language and count of pull requests merged after
                                                                   the cutoff; --write puts them in the file with the day they were read
  collect.py pulls --candidates CANDIDATES-V2.json --out DIR --per-repo N [--repo owner/name]
                                                                   the newest usable pull requests of each repository as correct candidates

A pull request is usable when it was merged after the cutoff, closes an issue of its repository, changes code and at least one test file, was not opened by
a bot and no later commit on the default branch reverts it. What is written for it: the code part of its diff as the patch, the paths of its test files as
hidden_tests (never their text), and the issue's words. `full_suite` and the two people's `labels` stay empty: custody.py split refuses a correct case until
the suite was run and says how many labels are missing. Wrong changes are not collected here; they come from agent runs that passed the visible tests.
"""

import argparse
import datetime as dt
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

GH = os.environ.get("COLLECT_GH", "gh")
PERMISSIVE = {"MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "Zlib", "Unlicense", "0BSD"}
TEST_PATH = re.compile(r"(^|/)(tests?|__tests__|testdata|spec|e2e|fixtures|__snapshots__)/|(^|/)test_[^/]+\.py$|_test\.(py|go)$|\.(test|spec)\.[cm]?[jt]sx?$|(Test|Tests|IT)\.(java|kt|cs)$", re.I)
CODE_PATH = re.compile(r"\.(py|[cm]?[jt]sx?|go|rs|java|kt|cs|rb|php|c|cc|cpp|h|hpp)$")
REPO_RE = re.compile(r"^[\w.-]+/[\w.-]+$")


def die(msg):
    print(f"collect: {msg}", file=sys.stderr)
    raise SystemExit(2)


def gh(*args, text=False):
    r = subprocess.run([GH, "api", *args], capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout).strip().splitlines()[-1][:200] if (r.stderr or r.stdout).strip() else "gh gave no answer")
    return r.stdout if text else json.loads(r.stdout)


def load(path):
    try:
        d = json.loads(Path(path).read_text())
        assert re.match(r"^\d{4}-\d{2}-\d{2}$", d["checker_cutoff"])
        assert all(REPO_RE.match(r["repo"]) for r in d["repositories"])
    except (OSError, ValueError, KeyError, AssertionError, TypeError):
        die(f"{path} is not a candidates file with checker_cutoff and repositories")
    return d


def merged_after(repo, cutoff):
    return gh("-X", "GET", "search/issues", "-f", f"q=repo:{repo} is:pr is:merged merged:>{cutoff}", "-f", "per_page=1")["total_count"]


def cmd_repos(a):
    d = load(a.candidates)
    today = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d")
    for r in d["repositories"]:
        try:
            m = gh(f"repos/{r['repo']}")
            r["licence"] = (m.get("license") or {}).get("spdx_id") or "none reported"
            r["main_language"] = m.get("language")
            r["archived"] = bool(m.get("archived"))
            r["merged_after_cutoff"] = merged_after(r["repo"], d["checker_cutoff"])
            r["usable"] = not r["archived"] and r["licence"] in PERMISSIVE and r["merged_after_cutoff"] > 0
            r["read_on"] = today
            r.pop("problem", None)
        except RuntimeError as e:
            r["usable"], r["problem"] = False, str(e)
        time.sleep(a.pause)  # the search API allows 30 calls a minute
    use = [r for r in d["repositories"] if r["usable"]]
    d["measured"] = {"read_on": today, "usable_repositories": len(use), "languages": sorted({r["language"] for r in use}),
                     "with_service_or_database": sum(1 for r in use if r["service"]), "monorepos": sum(1 for r in use if r["monorepo"]),
                     "merged_after_cutoff": sum(r["merged_after_cutoff"] for r in use)}
    if a.write:
        Path(a.candidates).write_text(json.dumps(d, indent=2) + "\n")
    for r in d["repositories"]:
        print(f"{r['repo']}: {r.get('problem') or ('usable' if r['usable'] else 'not usable')}, {r.get('licence')}, {r.get('main_language')}, {r.get('merged_after_cutoff')} merged after {d['checker_cutoff']}")
    print(json.dumps(d["measured"]))
    return 0


QUERY = """query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){pullRequests(states:MERGED,first:$n,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{
number title mergedAt baseRefOid mergeCommit{oid} author{__typename login} files(first:100){totalCount nodes{path}}
closingIssuesReferences(first:2){nodes{number title body repository{nameWithOwner}}}}}}}"""


def reverted(repo, sha, number):
    """True, False, or None when GitHub gave no answer: an unread one is never written as checked."""
    try:
        commits = gh("-X", "GET", "search/commits", "-f", f'q=repo:{repo} "This reverts commit {sha}"', "-f", "per_page=20")["items"]
        pulls = gh("-X", "GET", "search/issues", "-f", f'q=repo:{repo} is:pr is:merged in:title Revert "#{number}"', "-f", "per_page=20")["items"]
        # the search also answers with the commit that has this hash, so the words are read again here
        return any(f"This reverts commit {sha}" in c["commit"]["message"] for c in commits) or any(re.match(r"\W*revert\b", p["title"], re.I) and re.search(rf"#{number}\b", p["title"]) for p in pulls)
    except (RuntimeError, KeyError, TypeError):
        return None


def code_part(diff):
    """The files of a diff that are not on the test side."""
    parts = re.split(r"(?m)^(?=diff --git )", diff)
    return "".join(p for p in parts if p.startswith("diff --git ") and not TEST_PATH.search(re.match(r"diff --git a/(.*?) b/", p).group(1)))


def usable(pr, repo, cutoff):
    paths = [f["path"] for f in pr["files"]["nodes"]]
    issue = next((i for i in pr["closingIssuesReferences"]["nodes"] if i["repository"]["nameWithOwner"].lower() == repo.lower()), None)
    ok = (pr["mergedAt"][:10] > cutoff and (pr["author"] or {}).get("__typename") != "Bot" and pr["mergeCommit"] and issue and pr["files"]["totalCount"] <= 100
          and any(TEST_PATH.search(p) for p in paths) and any(CODE_PATH.search(p) and not TEST_PATH.search(p) for p in paths))
    return (issue, paths) if ok else None


def cmd_pulls(a):
    d = load(a.candidates)
    out = Path(a.out)
    (out / "patches").mkdir(parents=True, exist_ok=True)
    cases = []
    for r in d["repositories"]:
        if not r.get("usable") or (a.repo and r["repo"] != a.repo):
            continue
        owner, name = r["repo"].split("/")
        try:
            nodes = gh("graphql", "-f", f"query={QUERY}", "-f", f"owner={owner}", "-f", f"name={name}", "-F", "n=100")["data"]["repository"]["pullRequests"]["nodes"]
        except (RuntimeError, KeyError, TypeError) as e:
            print(f"{r['repo']}: not read: {e}", file=sys.stderr)
            continue
        got = 0
        for pr in nodes:
            if got >= a.per_repo:
                break
            fit = usable(pr, r["repo"], d["checker_cutoff"])
            if not fit:
                continue
            issue, paths = fit
            was = reverted(r["repo"], pr["mergeCommit"]["oid"], pr["number"])
            time.sleep(a.pause)
            if was is not False:
                continue
            try:
                patch = code_part(gh("-H", "Accept: application/vnd.github.v3.diff", f"repos/{r['repo']}/pulls/{pr['number']}", text=True))
            except RuntimeError:
                continue
            cid = f"{owner}-{name}-{pr['number']}"
            (out / "patches" / f"{cid}.patch").write_text(patch)
            cases.append({"id": cid, "repo": r["repo"], "language": r["language"], "kind": "correct", "stratum": "correct", "patch": f"patches/{cid}.patch",
                          "source": f"https://github.com/{r['repo']}/pull/{pr['number']}", "issue": f"{r['repo']}#{issue['number']}", "problem": f"{issue['title']}\n\n{issue['body'] or ''}",
                          "base_commit": pr["baseRefOid"], "merge_commit": pr["mergeCommit"]["oid"], "merged_at": pr["mergedAt"][:10], "service": r["service"], "monorepo": r["monorepo"],
                          "hidden_tests": [p for p in paths if TEST_PATH.search(p)], "reverted": False, "full_suite": None, "labels": None})
            got += 1
        print(f"{r['repo']}: {got}")
    pool = {"checker_model": d["checker_model"], "checker_cutoff": d["checker_cutoff"], "collected_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "cases": cases}
    (out / "pool.json").write_text(json.dumps(pool, indent=2) + "\n")
    print(f"collect: {len(cases)} correct candidates from {len({c['repo'] for c in cases})} repositories; their full suites and two people's labels are still to do")
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(prog="collect.py", description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="c", required=True)
    r = sub.add_parser("repos")
    r.add_argument("--write", action="store_true")
    p = sub.add_parser("pulls")
    p.add_argument("--out", required=True)
    p.add_argument("--per-repo", type=int, default=30)
    p.add_argument("--repo")
    for s in (r, p):
        s.add_argument("--candidates", required=True)
        s.add_argument("--pause", type=float, default=2.2)
    a = ap.parse_args(argv)
    return {"repos": cmd_repos, "pulls": cmd_pulls}[a.c](a)


if __name__ == "__main__":
    sys.exit(main())
