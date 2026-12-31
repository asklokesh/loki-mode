#!/usr/bin/env python3
"""loki backlog: run one v10 issue-mode run per open issue, N in parallel (D51).

    loki backlog owner/repo --all | --label X | --issues 1,2,3
                 [--concurrency N] [--slots N] [--dry-run]
    loki backlog jira:PROJ | linear:TEAM  (same options; Jira and Linear items)

Each issue gets its own git worktree and branch (loki/backlog-N) beside the
checkout; the launcher runs inside it. Success = the child exited 0 (the engine's
ladder: 0 VERIFIED, 1 FAILED, 3 BUDGET_STOP, 4 BLOCKED, 5 STALLED, 6 NOT PROVEN). A
draft PR from a failed run is still FAILED; a NOT PROVEN run counts only with its PR.
A split issue prints one Outcome and one Cost line for all its slices, so its
spend reaches the day ledger like any run. Exit: 0 all ok, 3 only budget stops, 1 other
failures, 2 usage/config error.

Unit mode (D61 slice 10): --dag FILE [--group G] also runs the units of a
decomposer DAG (engine10 Dag JSON: units[] with id, items, writeSet, optional
deps; edges[] {from,to} mean "to" waits for "from"). Unit n runs on branch
loki/unit-<group>-<n> in worktree unit-<group>-<n>, shares the one slot pool
with issues, starts only after every parent passed, and is SKIPPED when a
parent did not. The launcher gets the unit task text plus --no-pr, and the env
LOKI_GROUP_ID, LOKI_UNIT_ID, LOKI_UNIT_N, LOKI_UNIT_DEPS, LOKI_UNIT_WRITE_SET.
Passing unit branches are kept for the integrator; issue mode is unchanged.

Triage: before anything runs, every issue is classified by the triage router
(loki-ts/src/features/triage.ts, via `loki internal triage`) as implement (run
it; a large issue, by the one rule in features/decompose.ts deliverables, runs
and the engine splits it into slices), spec (vague or ambiguous: draft
.loki/specs/<slug>.md with `loki plan --spec`, run nothing, print the command to
run it after review) or human (never run headless; listed with the reason). --dry-run prints the class and reason per issue. A label
loki:implement, loki:spec or loki:human forces the class; LOKI_TRIAGE=0 turns
the router off (every issue runs, as before). The class and reason reach each
child run as LOKI_TRIAGE_CLASS / LOKI_TRIAGE_REASON, which the engine records in
the run events, the receipt and the PR body.

Jira and Linear: `jira:PROJ` or `linear:TEAM` in place of owner/repo lists that
project's open items with `loki internal tracker-list` (features/tracker_intake.ts,
the same credentials as `loki jira:PROJ-1`), triages them the same way and runs
each as `loki jira:PROJ-N` / `loki linear:TEAM-N` from the current checkout.
--issues takes item numbers (12 means PROJ-12). A large Jira or Linear item runs
as one run: the engine splits only GitHub issues today.

What the user sees: one line per state change (queued, running with the log
path, the result), a heartbeat line every LOKI_BACKLOG_HEARTBEAT_S seconds
(default 120, 0 off) naming what still runs, and at the end one row per item
(cost, time, result with its PR or PR count) plus one Total line (done, not
done, PRs, cost, time). Child output goes only to <checkout>-backlog/logs. A
SIGINT or SIGTERM stops the children and still prints the rows and the Total
(exit 130). A finished run's receipts are kept under
<checkout>-backlog/receipts/<item> before its worktree is removed; if that copy
fails the worktree is kept. An item another backlog run is working on is not run.

LOKI_BACKLOG_LOCAL_ORIGIN=1 (off by default) accepts a checkout whose origin is
a local bare repository (an absolute path, the rule engine10-push.sh uses):
issues are still read from owner/repo, and each run publishes its branch to
that bare repository and prints PR: local://<path>#<branch>. For rehearsals and
tests: branches and PRs go to the local bare repository; the run still uses GitHub for the issue itself.

Test seam: LOKI_BACKLOG_LAUNCHER replaces the real launcher (called with the
issue ref, cwd = the issue worktree).
"""
import argparse
import datetime
import fcntl
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import loki_yaml  # noqa: E402
import worktree_prep  # noqa: E402

REPO_ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
TRACKER_RE = re.compile(r"^(jira|linear):([A-Za-z][A-Za-z0-9_]*)$")
# A tracker item key names worktree, branch and log paths: only PROJECT-<number> of the listed project is accepted.
ITEM_KEY_RE = r"^%s-\d+$"  # %s: the validated, uppercased project key
TRACKER_SECRETS = {"jira": ("JIRA_API_TOKEN", "JIRA_TOKEN", "LOKI_JIRA_TOKEN"), "linear": ("LINEAR_API_KEY", "LOKI_LINEAR_TOKEN")}  # each tracker's token and its aliases


def run_cap(budgets, env):
    """The per-run cap a child gets from loki.yaml. When both names are set the smaller caps, so neither name raises the other."""
    cur, old = budgets.get("per_run"), budgets.get("per_run_usd")
    if cur and old and not env.get("LOKI_BUDGET_PER_RUN_USD"):
        try:
            return min(cur, old, key=float)
        except (TypeError, ValueError):
            return cur
    return old or cur


def say(msg):
    print(msg, flush=True)


def die(msg, rc=2):
    print("loki backlog: " + msg, file=sys.stderr)
    return rc


def redact(text, token):
    return text.replace(token, "***") if token and len(token) >= 6 else text


def git(*args, cwd=None):
    return subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True)


def origin_slug(cwd):
    url = git("remote", "get-url", "origin", cwd=cwd).stdout.strip()
    host = os.environ.get("GH_HOST", "").strip().lower().split(":")[0] or "github.com"  # a company's own GitHub server (#996)
    m = re.search(r"(?:^|[/@])" + re.escape(host) + r"(?::\d+)?[:/]([^/]+/[^/]+?)(?:\.git)?/?$", url, re.I)
    return m.group(1) if m else ""


def local_bare_origin(cwd):
    """The origin path when it is a local bare repository (absolute, colon-free, its own git dir), else ""."""
    url = git("config", "--get", "remote.origin.url", cwd=cwd).stdout.strip()
    if not url.startswith("/") or ":" in url or not os.path.isdir(url):
        return ""
    real = os.path.realpath(url)
    if git("rev-parse", "--is-bare-repository", cwd=real).stdout.strip() != "true":
        return ""
    return url if os.path.realpath(git("rev-parse", "--absolute-git-dir", cwd=real).stdout.strip()) == real else ""


def _issue(i, repo):
    """One work item. key: the job-table key; label: how it prints; ref: what the launcher runs; slug: branch suffix."""
    labels = [l.get("name", "") if isinstance(l, dict) else str(l) for l in i.get("labels") or []]
    n = i["number"]
    return {"number": n, "key": n, "label": "#%d" % n, "ref": "%s#%d" % (repo, n), "slug": str(n), "split": True,
            "title": i.get("title") or "", "body": i.get("body") or "", "labels": labels}


def list_tracker(spec, label, numbers, env):
    """Jira/Linear items via `loki internal tracker-list` (features/tracker_intake.ts). Raises RuntimeError."""
    source, project = spec.split(":", 1)
    cmd = [os.path.join(REPO_ROOT, "bin", "loki"), "internal", "tracker-list", spec]
    if label:
        cmd += ["--label", label]
    if numbers:
        cmd += ["--issues", ",".join(str(n) for n in numbers)]
    r = subprocess.run(cmd, capture_output=True, text=True, env=env, stdin=subprocess.DEVNULL)
    try:
        rows = json.loads(r.stdout) if r.returncode == 0 else None
        if not isinstance(rows, list):
            raise ValueError("not a list")
        out = [{"number": int(x["number"]), "key": str(x["key"]), "label": str(x["key"]), "ref": "%s:%s" % (source, x["key"]),
                "slug": str(x["key"]), "split": False, "title": str(x.get("title") or ""), "body": str(x.get("body") or ""),
                "labels": [str(l) for l in x.get("labels") or []], "source": source} for x in rows]
    except (ValueError, TypeError, KeyError):
        why = (r.stderr.strip().splitlines() or ["no usable output"])[-1]
        raise RuntimeError("listing %s failed (%s)" % (spec, why))
    key_re = re.compile(ITEM_KEY_RE % re.escape(project))
    for i in out:
        if not key_re.fullmatch(i["key"]) or not str(i["number"]) == i["key"].rsplit("-", 1)[1]:
            raise RuntimeError("listing %s returned an invalid item key %r; refusing to use it in a path" % (spec, i["key"][:40]))
    missing = sorted(set(numbers or []) - {i["number"] for i in out})
    if missing:
        raise RuntimeError("%s has no item %s" % (spec, ", ".join("%s-%d" % (project.upper(), n) for n in missing)))
    return out


def list_issues(repo, label, env):
    cmd = ["gh", "issue", "list", "--repo", repo, "--state", "open", "--limit", "201",  # one more than taken, to see a cut list
           "--json", "number,title,labels,body"]
    if label:
        cmd += ["--label", label]
    r = subprocess.run(cmd, capture_output=True, text=True, env=env)
    if r.returncode != 0:
        raise RuntimeError("gh issue list failed: " + (r.stderr.strip().splitlines() or ["unknown error"])[0])
    rows = json.loads(r.stdout or "[]")
    if len(rows) > 200:
        say("backlog: the issue list was cut: only 200 of the open issues are taken, run again for the rest")
    return sorted((_issue(i, repo) for i in rows[:200]), key=lambda i: i["number"])


def view_issues(repo, numbers, env):
    out = []
    for n in numbers:
        r = subprocess.run(["gh", "issue", "view", str(n), "--repo", repo, "--json", "number,title,labels,body"],
                           capture_output=True, text=True, env=env)
        if r.returncode != 0:
            raise RuntimeError("gh issue view %d failed: %s" % (n, (r.stderr.strip().splitlines() or ["unknown error"])[0]))
        out.append(_issue(json.loads(r.stdout or "{}"), repo))
    return out


TRIAGE_CLASSES = ("implement", "spec", "human")


def triage(issues, top, env):
    """-> {key: (class, reason)} from `loki internal triage`; raises RuntimeError (fail closed: nothing untriaged runs)."""
    if os.environ.get("LOKI_TRIAGE") == "0":
        return {i["key"]: ("implement", "LOKI_TRIAGE=0: router off") for i in issues}
    if not issues:
        return {}
    items = [{"id": i["key"], "title": i["title"], "body": i["body"], "labels": i["labels"], "split": i["split"]} for i in issues]
    r = subprocess.run([os.path.join(REPO_ROOT, "bin", "loki"), "internal", "triage", "--repo-dir", top],
                       input=json.dumps(items), capture_output=True, text=True, env=env)
    try:
        rows = json.loads(r.stdout) if r.returncode == 0 else None
        got = {row["id"]: (row["class"], row["reason"]) for row in rows if row.get("class") in TRIAGE_CLASSES}
    except (ValueError, TypeError, KeyError, AttributeError):
        got = None
    if not got or set(got) != {i["key"] for i in issues}:
        why = (r.stderr.strip().splitlines() or ["no usable output"])[-1]
        raise RuntimeError("triage failed (%s); fix it, or set LOKI_TRIAGE=0 to run every issue untriaged" % why)
    return got


def without(env, keys):
    """A copy of env with keys removed."""
    return {k: v for k, v in env.items() if k not in keys}


def draft_spec(issue, top, env):
    """Draft .loki/specs/<slug>.md with `loki plan --spec` (one plan session). -> (ok, status line)."""
    task = issue["title"] + ("\n\n" + issue["body"] if issue["body"].strip() else "")
    r = subprocess.run([os.path.join(REPO_ROOT, "bin", "loki"), "plan", task, "--spec"], cwd=top,
                       capture_output=True, text=True, env=env, stdin=subprocess.DEVNULL)
    text = (r.stdout or "") + (r.stderr or "")
    m = re.search(r"^Spec written:\s+(\S+)", text, re.M) or re.search(r"spec exists:\s+(\S+)", text)
    if m:
        return True, "SPEC: %s drafted; after review run: loki start --spec %s" % (m.group(1), m.group(1))
    why = ([l for l in text.strip().splitlines() if l.strip()] or ["exit %d" % r.returncode])[-1]
    return False, "SPEC: draft failed (%s); run: loki plan '%s' --spec" % (why, issue["title"].replace("'", ""))


# ---- daily spend ledger (outside any worktree) -----------------------------
def ledger_path():
    return os.path.join(os.path.expanduser("~"), ".loki", "backlog-spend.json")


def spent_today():
    """USD spent today, 0.0 if no ledger yet, None if the ledger is unreadable (fail closed)."""
    try:
        with open(ledger_path()) as f:
            return float(json.load(f).get(datetime.date.today().isoformat(), 0))
    except FileNotFoundError:
        return 0.0
    except (OSError, ValueError, TypeError, AttributeError):
        return None


def add_spend(usd):
    p = ledger_path()
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p + ".lock", "a") as lock:  # one read-modify-write at a time across runs
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            with open(p) as f:
                data = json.load(f)
            if not isinstance(data, dict):
                raise ValueError("ledger is not an object")
        except FileNotFoundError:
            data = {}
        except (OSError, ValueError):
            # Keep the unreadable bytes; never overwrite history.
            try:
                os.replace(p, "%s.corrupt-%d" % (p, int(time.time())))
            except OSError:
                pass
            data = {}
        k = datetime.date.today().isoformat()
        data[k] = round(float(data.get(k, 0)) + usd, 6)
        tmp = "%s.tmp%d" % (p, os.getpid())
        with open(tmp, "w") as f:
            json.dump(data, f)
        os.replace(tmp, p)  # a reader never sees a half-written ledger


def pr_urls(text):
    """-> (distinct PR urls a run printed, how many more it only counted). local://: published to a local bare origin (engine10-push.sh)."""
    urls = list(dict.fromkeys(re.findall(r"^PR:\s+((?:https?|local)://\S+)", text, re.M)))
    more = re.search(r"^PR:\s+\(\+(\d+) more", text, re.M)  # issues_epic.ts prLines folds the rest into a count
    return urls, int(more.group(1)) if more else 0


def pr_count(text):
    urls, more = pr_urls(text)
    return len(urls) + more


def pr_text(text):
    """"PR <url>" for the one PR an issue should end in; a run that opened several says how many and why (its Combined line)."""
    urls, more = pr_urls(text)
    if not urls:
        return ""
    if len(urls) + more == 1:
        return "PR " + urls[0]
    why = re.search(r"^Combined:\s+(.+)$", text, re.M)
    note = " (%s)" % clip(why.group(1).strip(), 140) if why else ""
    return "%d PRs%s, first %s" % (len(urls) + more, note, urls[0])


def clip(s, n):
    return s if len(s) <= n else s[:n - 3] + "..."


def mins(seconds):
    return "%ds" % round(seconds) if seconds < 90 else "%dm" % round(seconds / 60.0)


def parse_result(rc, text):
    """-> (ok, status line text, cost_usd or None)."""
    pr = pr_text(text)
    why = re.search(r"^(?:Reason|Left):\s+(?!nothing$)(.+)$", text, re.M)
    cost = re.search(r"^Cost:\s+(?:partial:\s+)?\$([0-9]+(?:\.[0-9]+)?)", text, re.M)
    usd = float(cost.group(1)) if cost else None
    plan = re.search(r"^Split planning:\s+(?:partial:\s+)?\$([0-9]+(?:\.[0-9]+)?)", text, re.M)  # a refused split's planning sessions
    if plan:
        usd = (usd or 0.0) + float(plan.group(1))
    reason = why.group(1).strip() if why else ""
    if rc == 0:
        return True, pr or "VERIFIED", usd
    if rc == 4:
        return False, "BLOCKED: " + (reason or "see the run log"), usd
    if rc == 3:
        return False, "BUDGET_STOP: " + (reason or "run cost cap reached"), usd
    if rc == 6:  # NOT PROVEN: some proof missing; counts as done only with its (draft) PR
        return bool(pr), ("NOT PROVEN, " + pr) if pr else "NOT PROVEN: " + (reason or "not every check proven"), usd
    return False, "FAILED: " + (reason or "exit %d" % rc), usd


MAX_DAG_UNITS = 500
MAX_DAG_EDGES = 5000
UNIT_ID_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.:/-]{0,127}$")


def load_dag(path, group):
    """-> (group, units) where units = [{n, id, task, deps(list of ids), write_set}] or raises ValueError."""
    try:
        with open(path) as f:
            dag = json.load(f)
    except (OSError, ValueError) as e:
        raise ValueError("cannot read DAG %s: %s" % (path, e))
    raw = dag.get("units") if isinstance(dag, dict) else None
    if not isinstance(raw, list) or not raw:
        raise ValueError("DAG has no units")
    group = group or str(dag.get("group") or "g1")
    if not re.match(r"^[A-Za-z0-9_][A-Za-z0-9_.-]*$", group) or ".." in group:
        raise ValueError("group must match [A-Za-z0-9_][A-Za-z0-9_.-]* with no '..', got %r" % group)
    if len(raw) > MAX_DAG_UNITS:
        raise ValueError("DAG has %d units, the limit is %d" % (len(raw), MAX_DAG_UNITS))
    ids = []
    for u in raw:
        uid = str(u.get("id", "")) if isinstance(u, dict) else ""
        if not uid or uid in ids:
            raise ValueError("DAG unit ids must be present and unique (got %r)" % uid)
        if not UNIT_ID_RE.match(uid):
            raise ValueError("DAG unit id %r is invalid (allowed: %s)" % (uid, UNIT_ID_RE.pattern))
        ids.append(uid)
    deps = {i: [] for i in ids}
    for u in raw:
        for d in u.get("deps") or []:
            deps[str(u["id"])].append(str(d))
    edges = dag.get("edges") or []
    if not isinstance(edges, list) or len(edges) > MAX_DAG_EDGES:
        raise ValueError("DAG edges must be a list of at most %d entries" % MAX_DAG_EDGES)
    for e in edges:
        if not isinstance(e, dict):
            raise ValueError("DAG edge must be an object, got %r" % (e,))
        src, dst = str(e.get("from")), str(e.get("to"))
        if src not in deps or dst not in deps:
            raise ValueError("DAG edge %s -> %s names an unknown unit id" % (src, dst))
        if src not in deps[dst]:
            deps[dst].append(src)
    for i, ds in deps.items():
        for d in ds:
            if d not in deps or d == i:
                raise ValueError("unit %s depends on unknown or itself: %s" % (i, d))
    left = dict(deps)
    while left:
        free = [i for i, ds in left.items() if not [d for d in ds if d in left]]
        if not free:
            raise ValueError("DAG has a dependency cycle among: " + ", ".join(sorted(left)))
        for i in free:
            del left[i]
    units = []
    for n, u in enumerate(raw, 1):
        uid = str(u["id"])
        items = u.get("items") or []
        task = "\n".join(str(x) for x in items) or str(u.get("task") or uid)
        if task.lstrip().startswith("-"):
            raise ValueError("unit %s task text starts with '-' and would be read as an option" % uid)
        units.append({"n": n, "id": uid, "deps": deps[uid], "write_set": list(u.get("writeSet") or []),
                      "task": task, "done": u.get("done") is True,
                      "base": str(u.get("base") or ""),
                      "spec": u["spec"] if isinstance(u.get("spec"), str) and os.path.isabs(u["spec"]) else ""})
    return group, units


def deps_note(task, skipped):
    """Task text plus a line naming dependency dirs the worktree prep did not copy."""
    return "%s\n\nThese dependency directories were not copied into this worktree: %s. Install them before building or testing." % (
        task, ", ".join(skipped))


def main(argv):
    ap = argparse.ArgumentParser(prog="loki backlog", add_help=True)
    ap.add_argument("repo")
    sel = ap.add_mutually_exclusive_group()
    sel.add_argument("--all", action="store_true")
    sel.add_argument("--label")
    sel.add_argument("--issues")
    ap.add_argument("--concurrency", type=int)
    ap.add_argument("--slots", type=int, help="provider cap on parallel runs; the effective concurrency is the lower of this and --concurrency/loki.yaml")
    ap.add_argument("--provider", help="provider for every child run; wins over loki.yaml provider:")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--dag", help="decomposer DAG JSON; its units run on loki/unit-<group>-<n>")
    ap.add_argument("--group", help="unit group id (default: the DAG's group, else g1)")
    a = ap.parse_args(argv)

    tracker = TRACKER_RE.match(a.repo)
    if tracker:  # jira:proj is jira:PROJ: tracker project keys are uppercase
        a.repo = "%s:%s" % (tracker.group(1), tracker.group(2).upper())
        tracker = TRACKER_RE.match(a.repo)
    if tracker and os.environ.get("LOKI_TRACKER_INTAKE") == "0":
        return die("LOKI_TRACKER_INTAKE=0 disables Jira and Linear; unset it to run %s" % a.repo)
    if not (REPO_RE.match(a.repo) or tracker):
        return die("repo must be owner/repo, jira:PROJ or linear:TEAM, got %r" % a.repo)
    if not (a.all or a.label or a.issues or a.dag):
        return die("choose one of --all, --label X, --issues 1,2,3, --dag FILE")
    group, dag_units = None, []
    if a.dag:
        try:
            group, dag_units = load_dag(a.dag, a.group)
        except ValueError as e:
            return die(str(e))
    numbers = None
    if a.issues:
        if not re.match(r"^\d+(,\d+)*$", a.issues):
            return die("--issues takes a comma-separated list of numbers, got %r" % a.issues)
        numbers = [int(n) for n in a.issues.split(",")]

    try:
        cfg, cfg_path, errors = loki_yaml.load()
    except loki_yaml.CannotCheck as e:
        return die("could not read loki.yaml: %s" % e)
    if errors:
        print("loki backlog: invalid configuration (%s):" % (cfg_path or "environment"), file=sys.stderr)
        for e in errors:
            print("  - " + e, file=sys.stderr)
        return 2
    conc = a.concurrency if a.concurrency is not None else cfg.get("concurrency", 2)
    if conc < 1:
        return die("--concurrency must be >= 1")
    if a.slots is not None:
        if a.slots < 1:
            return die("--slots must be >= 1")
        # An explicit --concurrency is capped too: the provider limit always wins.
        conc = min(a.slots, a.concurrency) if a.concurrency is not None else a.slots

    env = dict(os.environ)
    token = ""
    tok_env = cfg.get("git", {}).get("token_env")
    if tok_env:
        token = os.environ.get(tok_env, "")
        if not token:
            return die("git.token_env names %s but that environment variable is not set" % tok_env)
        env["GH_TOKEN"] = env["GITHUB_TOKEN"] = token

    top = git("rev-parse", "--show-toplevel").stdout.strip()
    if not top:
        return die("run this from a checkout of %s" % a.repo)
    local_origin = local_bare_origin(top) if os.environ.get("LOKI_BACKLOG_LOCAL_ORIGIN") == "1" and not tracker else ""
    if not tracker and not local_origin and origin_slug(top).lower() != a.repo.lower():
        return die("this checkout's origin is %r, not %s; cd into a checkout of %s"
                   % (origin_slug(top) or "unknown", a.repo, a.repo))

    for u in dag_units:
        b = u["base"]
        if not b or re.match(r"^[0-9a-f]{7,64}$", b):
            continue
        # A ref-name base is resolved to a SHA; an unresolvable one fails loudly, never falls back to origin/HEAD.
        r = git("rev-parse", "--verify", "-q", "--end-of-options", b + "^{commit}", cwd=top) if not b.startswith("-") else None
        sha = r.stdout.strip() if r is not None and r.returncode == 0 else ""
        if not re.match(r"^[0-9a-f]{40,64}$", sha):
            return die("unit %s base %r is not a commit SHA or a resolvable ref" % (u["id"], b))
        u["base"] = sha

    try:
        if tracker:
            issues = list_tracker(a.repo, a.label, numbers, env) if (numbers or a.all or a.label) else []
        else:
            issues = (view_issues(a.repo, numbers, env) if numbers
                      else list_issues(a.repo, a.label, env) if (a.all or a.label) else [])
        klass = triage(issues, top, env)
    except RuntimeError as e:
        return die(redact(str(e), token), 1)

    say("backlog: %s concurrency %d, %d issue(s)" % (a.repo, conc, len(issues))
        + (", %d unit(s) in group %s" % (len(dag_units), group) if dag_units else ""))
    for i in issues:
        c, why = klass[i["key"]]
        say("backlog: %s %-9s %s | %s" % (i["label"], c, i["title"], why))
    if a.dry_run:
        n_of = lambda c: sum(1 for i in issues if klass[i["key"]][0] == c)  # noqa: E731
        n_large = sum(1 for i in issues if i["split"] and klass[i["key"]][0] == "implement" and klass[i["key"]][1].endswith("runs split into slices"))  # WHOLE-FIRST: only a reason that says so counts
        if issues:
            say("backlog: dry run: %d would run%s, %d would get a drafted spec, %d need a human; nothing launched"
                % (n_of("implement"), " (%d split into slices)" % n_large if n_large else "", n_of("spec"), n_of("human")))
        for u in dag_units:
            say("backlog: would run unit %s-%d (%s) after: %s" % (group, u["n"], u["id"], ", ".join(u["deps"]) or "nothing"))
        return 0
    if not issues and not dag_units:
        say("backlog: nothing to do")
        return 0

    # ---- launch ------------------------------------------------------------
    wt_root = top.rstrip("/") + "-backlog"
    os.makedirs(os.path.join(wt_root, "logs"), exist_ok=True)
    launcher = os.environ.get("LOKI_BACKLOG_LAUNCHER") or os.path.join(REPO_ROOT, "bin", "loki")
    child_env = dict(env, LOKI_NO_BROWSER="1")
    for key, var in (("models.default", "LOKI_MODEL_DEVELOPMENT"), ("models.cheap", "LOKI_MODEL_FAST")):
        sect, name = key.split(".")
        if cfg.get(sect, {}).get(name):
            child_env[var] = cfg[sect][name]
    if a.provider:
        child_env["LOKI_PROVIDER"] = a.provider
    elif cfg.get("provider"):
        child_env["LOKI_PROVIDER"] = cfg["provider"]
    # per-run cap forwarded to each child; an exported LOKI_BUDGET_LIMIT wins over loki.yaml
    bud = cfg.get("budgets", {})
    per_run = run_cap(bud, env)
    if per_run and not env.get("LOKI_BUDGET_LIMIT"):
        child_env["LOKI_BUDGET_LIMIT"] = str(per_run)
    group_cap = None  # a DAG group shares one total: the run cap bounds the sum of its units, not each unit
    if dag_units:
        try:
            group_cap = float(env.get("LOKI_BUDGET_LIMIT") or 0) or None
        except ValueError:
            group_cap = None
    day_cap = cfg.get("budgets", {}).get("per_day_usd")

    # Triage: only implement issues run; spec issues get a drafted spec, human issues are listed.
    routed = {}  # key -> (ok, status) for issues that do not run
    labels = {i["key"]: i["label"] for i in issues}
    for i in issues:
        c, why = klass[i["key"]]
        if c == "human":
            routed[i["key"]] = (True, "HUMAN: " + why)
        elif c == "spec":
            ok, status = draft_spec(i, top, without(child_env, sum(TRACKER_SECRETS.values(), ())))
            routed[i["key"]] = (ok, "%s (%s)" % (status, why))
        if c != "implement":
            say("backlog: %s %s" % (i["label"], routed[i["key"]][1]))

    # One job table for issues and units: they share one slot pool.
    spec = {}
    for i in issues:
        n = i["key"]
        if n in routed:
            continue
        spec[n] = {"label": i["label"], "branch": "loki/backlog-%s" % i["slug"], "wt": "issue-%s" % i["slug"],
                   "cmd": [launcher, i["ref"]], "deps": [], "unit": False,
                   "env": {"LOKI_TRIAGE_CLASS": klass[n][0], "LOKI_TRIAGE_REASON": klass[n][1]},
                   # a child keeps only its own tracker's token (intake and writeback need it); the other tracker's never reaches it
                   "drop": [k for src, keys in TRACKER_SECRETS.items() if src != i.get("source") for k in keys]}
    key_of = {u["id"]: "unit-%s-%d" % (group, u["n"]) for u in dag_units}
    for u in dag_units:
        k = key_of[u["id"]]
        spec[k] = {"label": k, "branch": "loki/" + k, "wt": k, "unit": True,
                   "cmd": [launcher, u["task"], "--no-pr"],
                   "deps": [key_of[d] for d in u["deps"]],
                   "env": {"LOKI_GROUP_ID": group, "LOKI_UNIT_ID": u["id"], "LOKI_UNIT_N": str(u["n"]),
                           "LOKI_UNIT_DEPS": ",".join(u["deps"]), "LOKI_UNIT_WRITE_SET": "\n".join(u["write_set"])},
                   "done": u["done"], "base": u["base"], "drop": sum(TRACKER_SECRETS.values(), ())}  # a unit is a text task: no tracker token
        if u["spec"]:  # frozen group acceptance for unit_mode (wall.ts)
            spec[k]["env"].update(LOKI_UNIT_SPEC=u["spec"], LOKI_SPEED="1")
    state = {k: {"status": "queued", "ok": None, "cost": None, "ran": False, "prs": 0, "secs": None} for k in spec}
    for k in state:
        say("backlog: %s queued" % spec[k]["label"])
    for n, (ok, status) in routed.items():  # in the summary, never in the job queue
        state[n] = {"status": status, "ok": ok, "cost": None, "ran": False, "prs": 0, "secs": None}
    pending = list(spec)
    running = {}  # key -> (Popen, log path, worktree)
    locks = {}  # key -> open lock file of the item's worktree, held from before its removal until the job ends
    unmeasured = 0
    t_start = time.time()
    started = {}  # key -> launch time
    stop = []  # the signal that asked for a stop: the loop below ends, the children are stopped and the summary still prints
    done_at_signal = set()  # children that had already exited when the first signal came: they keep their real result

    def term_children():
        for k, (p, _l, _w) in list(running.items()):
            if k in done_at_signal:
                continue
            try:
                os.killpg(p.pid, signal.SIGTERM)
            except OSError:
                pass

    def on_signal(signum, _f):  # the children are told at once, even while a launch is still preparing a worktree
        if not stop:  # before any SIGTERM from us, an exited child finished on its own
            done_at_signal.update(k for k, (p, _l, _w) in list(running.items()) if p.poll() is not None)
        stop.append(signum)
        term_children()
    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    def stop_children():
        """SIGTERM every child's process group, give the engine its cancel grace, then SIGKILL what is left."""
        term_children()
        try:
            grace = float(os.environ.get("LOKI_BACKLOG_STOP_GRACE_S") or 30)
        except ValueError:
            grace = 30.0
        deadline = time.time() + grace
        for p, _l, _w in running.values():
            try:
                p.wait(timeout=max(0.1, deadline - time.time()))
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(p.pid, signal.SIGKILL)
                except OSError:
                    pass
                p.wait()

    def keep_receipts(k, wt):
        """Copy the run dirs (receipt, events, epic.json, slice receipts) out before the worktree goes. -> False if the copy failed."""
        src = os.path.join(wt, ".loki", "runs")
        if spec[k]["unit"] or os.path.islink(src) or not os.path.isdir(src):
            return True
        dst = os.path.join(wt_root, "receipts", spec[k]["wt"])
        try:
            if os.path.lexists(dst):  # an earlier run's receipts move aside under a dated name, never deleted
                base = "%s.%s" % (dst, time.strftime("%Y%m%d-%H%M%S", time.localtime(os.lstat(dst).st_mtime)))
                aside, i = base, 1
                while os.path.lexists(aside):
                    aside, i = "%s-%d" % (base, i), i + 1
                os.rename(dst, aside)
            shutil.copytree(src, dst, symlinks=True, ignore=shutil.ignore_patterns("worktrees", "node_modules"))
        except (OSError, shutil.Error):
            return False
        return True

    def harvest(k, wt):
        """Copy the newest unit receipt and events into the group dir before the worktree goes. -> False if the copy failed."""
        gid = spec[k]["env"].get("LOKI_GROUP_ID")
        uid = spec[k]["env"].get("LOKI_UNIT_ID")
        if not (spec[k]["unit"] and gid and uid):
            return True
        try:
            runs = os.path.join(wt, ".loki", "runs")
            if not os.path.isdir(runs):
                return True
            cands = [os.path.join(runs, d) for d in os.listdir(runs)
                     if not os.path.islink(os.path.join(runs, d))
                     and os.path.isfile(os.path.join(runs, d, "receipt.json"))]
            if not cands:
                return True
            src_dir = max(cands, key=lambda d: os.path.getmtime(os.path.join(d, "receipt.json")))
            dst_dir = os.path.join(top, ".loki", "groups", gid, "group", "units", uid)
            os.makedirs(dst_dir, mode=0o700, exist_ok=True)
            for name in ("receipt.json", "events.jsonl"):
                src, dst = os.path.join(src_dir, name), os.path.join(dst_dir, name)
                if os.path.islink(src) or os.path.islink(dst) or not os.path.isfile(src):
                    continue
                tmp = dst + ".tmp%d" % os.getpid()
                shutil.copyfile(src, tmp)
                os.replace(tmp, dst)
            # The sealed Wall copies travel with the receipt: integrate reruns them on the merged tree after the worktree is gone.
            wsrc, wdst = os.path.join(src_dir, "wall"), os.path.join(dst_dir, "wall")
            if os.path.isdir(wsrc) and not os.path.islink(wsrc) and not os.path.islink(wdst):
                shutil.rmtree(wdst, ignore_errors=True)
                os.makedirs(wdst, mode=0o700, exist_ok=True)
                for name in os.listdir(wsrc):
                    f = os.path.join(wsrc, name)
                    if os.path.isfile(f) and not os.path.islink(f):
                        shutil.copyfile(f, os.path.join(wdst, name))
        except OSError:
            return False
        return True

    def finish(k, stopped=False):
        nonlocal unmeasured
        p, log, wt = running.pop(k)
        state[k]["secs"] = time.time() - started[k]
        try:
            with open(log, errors="replace") as f:
                text = redact(f.read(), token)
            with open(log, "w") as f:
                f.write(text)
        except OSError:
            text = ""
        ok, status, usd = parse_result(p.returncode, text)
        if stopped:  # the child was killed mid-run: never read its exit code as the run's verdict
            ok, status = False, "STOPPED: interrupted%s; worktree kept at %s" % (", " + pr_text(text) if pr_text(text) else "", wt)
        if usd is None:
            unmeasured += 1
        else:
            add_spend(usd)
        state[k].update(status=status, ok=ok, cost=usd, prs=pr_count(text))
        say("backlog: %s %s" % (spec[k]["label"], status))
        copied = [harvest(k, wt), keep_receipts(k, wt)]
        if not all(copied):
            say("backlog: %s receipts could not be copied; worktree kept at %s (copy them before running this item again)" % (spec[k]["label"], wt))
        elif ok:
            git("worktree", "remove", "--force", wt, cwd=top)
            if not spec[k]["unit"]:  # a passing unit branch is kept for the integrator
                git("branch", "-D", spec[k]["branch"], cwd=top)
        locks.pop(k).close()

    def launch(k):
        s = spec[k]
        wt = os.path.join(wt_root, s["wt"])
        lock = open(os.path.join(wt_root, "logs", s["wt"] + ".lock"), "a")  # outside the worktree; never deleted
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            lock.close()
            state[k].update(status="FAILED: already running in another backlog run", ok=False)
            say("backlog: %s %s" % (s["label"], state[k]["status"]))
            return
        locks[k] = lock
        if os.path.exists(wt):
            git("worktree", "remove", "--force", wt, cwd=top)
        if os.environ.get("LOKI_WORKSPACES") != "0":  # on by default
            # Shared worktree prep (D51-B05): per-base lock, clean start point, deps copied.
            git("branch", "-D", s["branch"], cwd=top)
            try:
                prep = worktree_prep.prepare_worktree(top, wt, s["branch"], base=s.get("base") or None)
                if prep.get("deps_skipped"):
                    say("backlog: %s deps not copied (%s), the session installs them"
                        % (s["label"], ", ".join(prep["deps_skipped"])))
                    if s["unit"]:  # per-unit task text, outside the cached prompt prefix
                        s["cmd"] = [s["cmd"][0], deps_note(s["cmd"][1], prep["deps_skipped"])] + s["cmd"][2:]
                r = None
            except (RuntimeError, subprocess.CalledProcessError) as e:
                msg = getattr(e, "stderr", None) or str(e)
                r = subprocess.CompletedProcess([], 1, "", msg)
        else:
            r = git("worktree", "add", "-B", s["branch"], wt, s.get("base") or "HEAD", cwd=top)
        if r is not None and r.returncode != 0:
            locks.pop(k).close()
            err = (r.stderr.strip().splitlines() or ["git error"])[-1]
            state[k].update(status="FAILED: worktree: " + redact(err, token), ok=False)
            say("backlog: %s %s" % (s["label"], state[k]["status"]))
            return
        log = os.path.join(wt_root, "logs", s["wt"] + ".log")
        with open(log, "w") as lf:
            p = subprocess.Popen(s["cmd"], cwd=wt, env=without(dict(child_env, **s["env"]), s.get("drop", ())), stdout=lf,
                                 stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True)
        running[k] = (p, log, wt)
        started[k] = time.time()
        state[k].update(status="running", ran=True)
        say("backlog: %s running (log: %s)" % (s["label"], log))

    def next_ready():
        """First pending job whose parents all passed; skip jobs whose parent did not."""
        for k in list(pending):
            ds = spec[k]["deps"]
            bad = [d for d in ds if state[d]["ok"] is False]
            if bad:
                pending.remove(k)
                state[k].update(status="SKIPPED: dependency %s did not pass" % spec[bad[0]]["label"], ok=False)
                say("backlog: %s %s" % (spec[k]["label"], state[k]["status"]))
                return next_ready()
            if all(state[d]["ok"] is True for d in ds):
                pending.remove(k)
                return k
        return None

    try:
        beat_s = float(os.environ.get("LOKI_BACKLOG_HEARTBEAT_S") or 120)
    except ValueError:
        beat_s = 120.0
    last_beat = time.time()
    while (pending or running) and not stop:
        for k in [k for k, (p, _l, _w) in running.items() if p.poll() is not None]:
            finish(k)
        if beat_s > 0 and running and time.time() - last_beat >= beat_s:
            last_beat = time.time()
            say("backlog: %d running (%s), %d queued, %d finished, %s elapsed" % (
                len(running), ", ".join("%s %s" % (spec[k]["label"], mins(last_beat - started[k])) for k in running),
                len(pending), sum(1 for k in spec if state[k]["ok"] is not None), mins(last_beat - t_start)))
        while pending and len(running) < conc and not stop:
            group_spent = sum(st["cost"] or 0 for st in state.values())
            if group_cap and group_spent >= group_cap:
                for k in pending:
                    state[k].update(status="BUDGET_STOP: group budget $%.2f reached ($%.2f spent)" % (group_cap, group_spent), ok=False)
                    say("backlog: %s %s" % (spec[k]["label"], state[k]["status"]))
                pending = []
                break
            spent = spent_today() if day_cap else 0.0
            if day_cap and (spent is None or spent >= day_cap):
                for k in pending:
                    if spent is None:
                        state[k].update(status="BUDGET_STOP: daily budget $%.2f set but spend ledger unreadable (ledger unreadable)" % day_cap, ok=False)
                    else:
                        state[k].update(status="BUDGET_STOP: daily budget $%.2f reached ($%.2f spent)" % (day_cap, spent), ok=False)
                    say("backlog: %s %s" % (spec[k]["label"], state[k]["status"]))
                pending = []
                break
            k = next_ready()
            if k is None:
                break
            if spec[k].get("done"):
                state[k].update(status="VERIFIED (resumed)", ok=True)
                say("backlog: %s VERIFIED (resumed)" % spec[k]["label"])
                continue
            launch(k)
        if running:
            time.sleep(0.2)

    if stop:
        say("backlog: interrupted (signal %d); stopping %d running, %d never started" % (stop[0], len(running), len(pending)))
        stop_children()
        for k in list(running):
            finish(k, stopped=k not in done_at_signal)
        for k in pending:
            state[k].update(status="NOT STARTED: interrupted", ok=False)
        pending = []

    # ---- summary -----------------------------------------------------------
    say("")
    say("Summary: %s" % a.repo)
    say("%-14s %-10s %-6s %s" % ("ITEM", "COST", "TIME", "RESULT"))
    for n, s in state.items():
        say("%-14s %-10s %-6s %s" % (spec[n]["label"] if n in spec else labels[n], ("$%.2f" % s["cost"] if s["cost"] is not None else "unmeasured" if s["ran"] else "-"),
                                     mins(s["secs"]) if s["secs"] is not None else "-", s["status"]))
    measured = sum(s["cost"] or 0 for s in state.values())
    jobs = [s for n, s in state.items() if n in spec]  # routed spec and human issues never run: they are counted apart
    done = sum(1 for s in jobs if s["ok"])
    say("Total: %d done, %d not done%s; %d PR(s); cost $%.2f%s; time %s" % (
        done, len(jobs) - done, ", %d not run (spec or human)" % len(routed) if routed else "", sum(s["prs"] for s in jobs),
        measured, " (%d run(s) unmeasured, not counted as $0)" % unmeasured if unmeasured else "", mins(time.time() - t_start)))
    if stop:
        return 130
    bad = [s for s in state.values() if not s["ok"]]
    if not bad:
        return 0
    return 3 if all(s["status"].startswith("BUDGET_STOP") for s in bad) else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
