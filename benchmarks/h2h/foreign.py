#!/usr/bin/env python3
"""Foreign-patch harness: one published patch through the `loki start` check, in a public task image or on a local checkout.

Invoked through benchmarks/h2h/run.sh (`run.sh foreign run ...`, `run.sh foreign times DIR...`). New file because h2h.py runs
arms that BUILD a change (a contestant edits a repo) and no existing module takes a patch someone else wrote; the contestant
env, the Loki run metrics and the scrubbed HOME are reused from h2h.py, not copied.

A case is one task of a set file (benchmarks/sets/<set>.json) and one patch. The check is `loki "<task>" --no-pr --seal-existing
<patch>` (in-image.sh): the engine applies the patch, runs the proof session and the label rules, and starts no build session.
The label and the statement are written by this host process, outside the image, from what in-image.sh copied out.

Custody rule (GitHub issue 903): the hidden tests of a task are never read. The task text is the set's problem statement only,
so no `Check:` line or acceptance test can come from a hidden test; this module refuses a problem statement that is a hidden
path, refuses a patch that touches one, and never opens a hidden path (tests/min/h2h-harness.sh audits every open).
"""

import argparse
import hashlib
import json
import math
import os
import platform
import re
import resource
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE))
import h2h  # noqa: E402  contestant_env, make_home, loki_metrics, LOKI_EXIT are reused, not copied

SCHEMA = "loki.foreign-statement/1"
SESSIONS = ("none", "stub", "real")
# none: no model session can run (the zero-model part of a case: the label rules and Loki's own runs of the repository's checks;
# the label is a floor). stub: the e2e stub claude, for tests. real: the caller's claude CLI, paid; named on the command line.
STUB_BIN = ROOT / "tests" / "min" / "fixtures" / "e2e" / "bin"
IMAGE_PLATFORM = "linux/amd64"  # public task images are x86; on an ARM machine they run under emulation


def die(msg, code=2):
    print(f"foreign: {msg}", file=sys.stderr)
    raise SystemExit(code)


def sha256_file(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def load_set(path):
    """The set file: set name, the languages it covers (stated, never inferred), and its tasks."""
    path = Path(path)
    try:
        doc = json.loads(path.read_text())
    except (OSError, ValueError) as exc:
        die(f"cannot read set file {path}: {exc}")
    if not isinstance(doc, dict) or not isinstance(doc.get("set"), str) or not doc["set"]:
        die(f"{path}: no set name")
    langs = doc.get("languages")
    if not isinstance(langs, list) or not langs or not all(isinstance(x, str) and x for x in langs):
        die(f"{path}: the set file must state the languages it covers")
    tasks = doc.get("tasks")
    if not isinstance(tasks, list) or len({t.get("id") for t in tasks if isinstance(t, dict)}) != len(tasks):
        die(f"{path}: tasks missing or ids not unique")
    doc["_dir"] = path.parent
    return doc


def get_task(doc, task_id):
    task = next((t for t in doc["tasks"] if t.get("id") == task_id), None)
    if task is None:
        die(f"no task {task_id} in set {doc['set']}")
    for key in ("problem", "base_commit"):
        if not isinstance(task.get(key), str) or not task[key]:
            die(f"task {task_id}: missing {key}")
    return task


def hidden_paths(task):
    """Repository-relative paths of the task's hidden tests: a deny-list, compared as strings, never opened."""
    return [h for h in task.get("hidden_tests") or [] if isinstance(h, str)]


def problem_path(doc, task):
    """The problem statement file of a task. A problem that is, or sits under, a hidden test path is refused, so a check can
    never be derived from a hidden test."""
    rel = task["problem"]
    p = (doc["_dir"] / rel).resolve()
    hidden_dir = task.get("hidden_dir")
    if hidden_dir:
        hd = (doc["_dir"] / hidden_dir).resolve()
        if p == hd or hd in p.parents:
            die(f"task {task['id']}: the problem statement is inside the hidden test directory; refused")
    if any(rel == h or rel.endswith("/" + h) for h in hidden_paths(task)):
        die(f"task {task['id']}: the problem statement is a hidden test path; refused")
    return p


def patch_files(text):
    return sorted({m.group(1) for m in re.finditer(r"^diff --git a/(\S+) b/", text, re.M)})


def check_patch_paths(task, files):
    hit = sorted(set(files) & set(hidden_paths(task)))
    if hit:
        die(f"the patch touches hidden test path(s) {', '.join(hit)}; refused")


def sessions_env(mode, env, tmp):
    """Environment that decides which model sessions can run. none and stub drop every API key and point the CLI invoker at a
    stand-in claude, so no session can reach a model."""
    if mode == "real":
        return env
    for k in [k for k in env if k.startswith("ANTHROPIC_")]:
        del env[k]
    env["LOKI_E10_INVOKER"] = "cli"
    env["LOKI_NO_CAPTURE"] = "1"
    env["LOKI_CONTROL"] = "0"
    env["LOKI_ALLOW_UNPINNED_AGENT"] = "1"  # the stand-in claude is not the program Loki was tested with (13.0 pin check); no model runs, so there is nothing to pin
    env["LOKI_RECEIPT_SIGNING_KEY_FILE"] = str(tmp / "receipt-key.pem")
    if mode == "stub":
        env["H2H_PATH_PREFIX"] = str(STUB_BIN)
        env["LOKI_CLAUDE_CLI"] = str(STUB_BIN / "claude")
        env["E2E_STUB_MODE"] = "done"
        env["LOKI_E10_PLAN"] = "0"
        return env
    # A denied judge call still leaves a session with an unknown bill. Skip the call in zero-model mode.
    env["LOKI_JUDGE"] = "off"
    refuse = tmp / "bin" / "claude"
    refuse.parent.mkdir(parents=True, exist_ok=True)
    refuse.write_text("#!/bin/sh\necho 'foreign: no model session may run in a zero-model case' >&2\nexit 1\n")
    refuse.chmod(0o755)
    env["H2H_PATH_PREFIX"] = str(refuse.parent)
    env["LOKI_CLAUDE_CLI"] = str(refuse)
    return env


def image_command(cli, image, mounts, env, network):
    cmd = [cli, "run", "--rm", "--platform", IMAGE_PLATFORM, "--network", network]
    for host, ctr, ro in mounts:
        cmd += ["-v", f"{host}:{ctr}" + (":ro" if ro else "")]
    for k, v in sorted(env.items()):
        cmd += ["-e", f"{k}={v}"]
    return cmd + [image, "bash", "/loki/benchmarks/h2h/in-image.sh"]


def read_run(out):
    """The label and facts from what in-image.sh copied out, through the same reader the arms use."""
    rc_file = out / "exit_code"
    rc = int(rc_file.read_text().strip()) if rc_file.is_file() else None
    m = h2h.loki_metrics(out / "loki-state")
    secs = None
    try:
        real, user, system = (float(x) for x in (out / "time.txt").read_text().split()[-3:])
        secs = {"wall": real, "machine": round(user + system, 2)}
    except (OSError, ValueError):
        pass
    return rc, m, secs


LABEL_V2_KEYS = ("label_definition_version", "report_only", "label", "version_1_label", "writers", "writer_model", "writer_model_source", "combinations",
                 "lines", "tests", "revert", "author_tests", "cost_usd", "seconds")


def read_label_v2(out):
    """The version 2 statement in-image.sh left, or why there is none. It never takes the place of the label."""
    try:
        s = json.loads((out / "label-v2.json").read_text())
    except (OSError, ValueError):
        said = (out / "label-v2.out").read_text(errors="replace").strip().splitlines() if (out / "label-v2.out").is_file() else []
        return {"label_definition_version": 2, "label": None, "why": said[-1][:300] if said else "version 2 was not measured"}
    return {k: s.get(k) for k in LABEL_V2_KEYS}


def model_spend(metrics, sessions):
    cost = metrics.get("cost_usd")
    if metrics.get("unpriced_sessions"):
        return None
    if sessions == "none" and metrics.get("sessions") == 0 and (cost is None or (h2h.price(cost) and cost == 0)):
        return 0.0
    return cost if h2h.price(cost) else None


def run_case(args):
    doc = load_set(args.set)
    task = get_task(doc, args.task)
    patch = Path(args.patch).resolve()
    if not patch.is_file():
        die(f"no patch file {args.patch}")
    patch_text = patch.read_text(errors="replace")
    files = patch_files(patch_text)
    check_patch_paths(task, files)
    problem = problem_path(doc, task)
    if not problem.is_file():
        die(f"task {task['id']}: no problem statement at {problem}")
    runtime = "image" if args.image else "local"
    if runtime == "local" and not args.repo:
        die("a local case needs --repo (a checkout of the task's repository)")
    image = args.image
    work = Path(tempfile.mkdtemp(prefix="loki-h2h.foreign."))
    try:
        out = work / "out"
        out.mkdir()
        task_file = work / "task.txt"
        shutil.copyfile(problem, task_file)
        patch_copy = work / "change.patch"
        shutil.copyfile(patch, patch_copy)
        env = h2h.contestant_env(h2h.make_home(work / "home", link_auth=args.sessions == "real"), None)
        env = sessions_env(args.sessions, env, work)
        base = task["base_commit"]
        t0 = time.monotonic()
        ru0 = resource.getrusage(resource.RUSAGE_CHILDREN)
        if args.blind_writers:
            env["H2H_BLIND_WRITERS"] = str(args.blind_writers)
        if runtime == "local":
            repo = work / "repo"
            subprocess.run(["git", "clone", "-q", "--no-hardlinks", "--no-checkout", str(Path(args.repo).resolve()), str(repo)], check=True,
                           capture_output=True)
            run_env = dict(env, H2H_REPO=str(repo), H2H_BASE=base, H2H_PATCH=str(patch_copy), H2H_TASK=str(task_file),
                           H2H_LOKI=str(ROOT), H2H_OUT=str(out))
            if os.environ.get("H2H_FETCH_BUN"):
                run_env["H2H_FETCH_BUN"] = "1"
            proc = subprocess.run(["bash", str(HERE / "in-image.sh")], env=run_env, capture_output=True, text=True)
        else:
            ctr_env = {k: v for k, v in env.items() if k.startswith(("LOKI_", "E2E_")) or k in ("H2H_PATH_PREFIX", "H2H_BLIND_WRITERS")}
            ctr_env.update(H2H_REPO=args.image_repo, H2H_BASE=base, H2H_PATCH="/in/change.patch", H2H_TASK="/in/task.txt",
                           H2H_LOKI="/loki", H2H_OUT="/out", HOME="/tmp/loki-home")
            if "LOKI_CLAUDE_CLI" in ctr_env:
                ctr_env["LOKI_CLAUDE_CLI"] = ctr_env["LOKI_CLAUDE_CLI"].replace(str(work), "/in").replace(str(ROOT), "/loki")
            if "LOKI_RECEIPT_SIGNING_KEY_FILE" in ctr_env:
                ctr_env["LOKI_RECEIPT_SIGNING_KEY_FILE"] = "/out/receipt-key.pem"
            if "H2H_PATH_PREFIX" in ctr_env:
                ctr_env["H2H_PATH_PREFIX"] = ctr_env["H2H_PATH_PREFIX"].replace(str(work), "/in").replace(str(ROOT), "/loki")
            if os.environ.get("H2H_FETCH_BUN"):
                ctr_env["H2H_FETCH_BUN"] = "1"
            mounts = [(str(ROOT), "/loki", True), (str(out), "/out", False), (str(patch_copy), "/in/change.patch", True),
                      (str(task_file), "/in/task.txt", True), (str(work / "bin"), "/in/bin", True)] if (work / "bin").is_dir() else \
                     [(str(ROOT), "/loki", True), (str(out), "/out", False), (str(patch_copy), "/in/change.patch", True),
                      (str(task_file), "/in/task.txt", True)]
            network = "bridge" if args.sessions == "real" or os.environ.get("H2H_FETCH_BUN") else "none"
            proc = subprocess.run(image_command(os.environ.get("H2H_CONTAINER_CLI", "docker"), image, mounts, ctr_env, network),
                                  capture_output=True, text=True)
        wall = round(time.monotonic() - t0, 2)
        ru1 = resource.getrusage(resource.RUSAGE_CHILDREN)
        host_cpu = round((ru1.ru_utime - ru0.ru_utime) + (ru1.ru_stime - ru0.ru_stime), 2)
        rc, m, secs = read_run(out)
        if rc is None:
            die(f"the check did not run (exit {proc.returncode}): {(proc.stderr or proc.stdout).strip()[-400:]}", 3)
        label = m.get("receipt_verdict") or m.get("verdict") or h2h.LOKI_EXIT.get(rc, "NO_LABEL")
        cost = model_spend(m, args.sessions)
        statement = {
            "schema": SCHEMA,
            "set": doc["set"], "languages": doc["languages"], "task": task["id"], "task_language": task.get("language"),
            "label": label, "exit_code": rc, "run_id": m.get("run_id"),
            "held_by": m.get("held_by") or [], "not_proven": m.get("not_proven") or [],
            "patch": {"source": args.patch_source, "sha256": sha256_file(patch), "files": files, "built_by_loki": False,
                      "build_session": False, "applied_by": "loki start --seal-existing"},
            "task_text": {"from": "the set's problem statement only", "sha256": sha256_file(problem)},
            "hidden_tests": {"read": False, "paths_checked": len(hidden_paths(task))},
            "base_commit": base, "runtime": runtime, "image": image, "platform": IMAGE_PLATFORM if runtime == "image" else platform.machine(),
            "sessions": args.sessions, "model_sessions": m.get("sessions", 0),
            "stage_sessions": {k: v["sessions"] for k, v in (m.get("stages") or {}).items() if v.get("sessions")}, "model_cost_usd": cost,
            "known_model_cost_usd": h2h.subtotal(m), "unpriced_sessions": m.get("unpriced_sessions", 0),
            "wall_seconds": wall, "machine_seconds": (secs or {}).get("machine"), "loki_wall_seconds": (secs or {}).get("wall"),
            "host_cpu_seconds": host_cpu, "compute": args.compute or f"{platform.system()} {platform.machine()} (this machine)",
        }
        if args.blind_writers:
            statement["label_v2"] = read_label_v2(out)
        dest = Path(args.out) / doc["set"] / task["id"] / statement["patch"]["sha256"][:12]
        dest.mkdir(parents=True, exist_ok=True)
        (dest / "statement.json").write_text(json.dumps(statement, indent=2, sort_keys=True) + "\n")
        (dest / "label.txt").write_text(label + "\n")
        for name in ("loki.out",):
            if (out / name).is_file():
                shutil.copyfile(out / name, dest / name)
        print(f"{doc['set']} {task['id']} {label} wall {wall}s machine {statement['machine_seconds']}s ({statement['compute']})")
        print(f"statement: {dest / 'statement.json'}")
        return 0
    finally:
        shutil.rmtree(work, ignore_errors=True)


def times(args):
    """A markdown table of the timing fields of the statements under the given directories, for the release notes."""
    rows = []
    for d in args.dirs:
        for p in sorted(Path(d).rglob("statement.json")):
            try:
                s = json.loads(p.read_text())
            except ValueError:
                continue
            if s.get("schema") == SCHEMA:
                rows.append(s)
    if not rows:
        die("no statements found")
    print("| task | label | wall s | machine s | compute | model spend |")
    print("| --- | --- | --- | --- | --- | --- |")
    for s in rows:
        cost = s.get("model_cost_usd")
        spend = f"${cost}" if h2h.price(cost) and not s.get("unpriced_sessions") else "unpriced"
        print(f"| {s['task']} | {s['label']} | {s['wall_seconds']} | {s['machine_seconds']} | {s['compute']} | {spend} |")
    return 0


def upper_bound(k, n, tail):
    """The largest rate that gives k or fewer in n with probability `tail` (one side of a Clopper-Pearson interval)."""
    if n == 0 or k >= n:
        return 1.0
    lo, hi = k / n, 1.0
    for _ in range(60):
        p = (lo + hi) / 2
        at_most = sum(math.comb(n, i) * p**i * (1 - p) ** (n - i) for i in range(k + 1))
        lo, hi = (p, hi) if at_most > tail else (lo, p)
    return hi


def interval(k, n):
    """The 95% range of a rate seen k times in n."""
    return [round(1 - upper_bound(n - k, n, 0.025), 4) if n and k else 0.0, round(upper_bound(k, n, 0.025), 4)]


STILL_PASSES = "it still passes with the change taken back"  # engine10/label_v2.ts author_tests
WAYS = ("version 1", "one_writer", "one_writer_revert", "two_writers_revert")


def labels_of(statement):
    """Each way of counting with its label definition version. Counts of two versions are never added up."""
    v2 = statement.get("label_v2") or {}
    combos = v2.get("combinations") or {}
    # A missing label, process status or malformed value is not an observation of a hold.
    labels = ("VERIFIED", "TESTED", "NOT_PROVEN", "FAILED")
    v1 = statement.get("label")
    version = statement.get("label_definition_version", 1)
    if (type(version) is not int or version != 1
            or v1 not in labels + ("ALREADY_SATISFIED", "SPEC_CONFLICT", "PARTIAL", "READY FOR REVIEW")):
        v1 = None
    version = v2.get("label_definition_version", 2)
    if type(version) is not int or version != 2 or not isinstance(combos, dict):
        combos = {}
    return {way: (1, v1) if way == "version 1" else (2, combos.get(way) if combos.get(way) in labels else None) for way in WAYS}


def score(args):
    """Counts for every way of counting over the statements under DIRS, against cases.json (benchmarks/sets/custody.py split writes it). Wrong changes
    are the plausible-wrong stratum alone; the other strata are printed apart. The rows are what gate C2 is decided from; nothing here decides it."""
    cases = {}
    for c in json.loads(Path(args.cases).read_text()):
        if c["id"] in cases:
            die(f"duplicate case id {c['id']}: each case counts once")
        cases[c["id"]] = c
    rows, unknown = [], 0
    for d in args.dirs:
        for p in sorted(Path(d).rglob("statement.json")):
            try:
                s = json.loads(p.read_text())
            except ValueError:
                continue
            if not isinstance(s, dict) or s.get("schema") != SCHEMA:
                continue
            if s.get("label_v2") is not None and not isinstance(s["label_v2"], dict):
                die(f"invalid label_v2 in {p}")
            case = cases.get(s["task"])
            if case is None:
                unknown += 1
                continue
            if any(c is case for c, _ in rows):
                die(f"two statements for case {s['task']}: each case counts once, so give the folder of one measurement")
            rows.append((case, s))
    if not rows:
        die("no statement belongs to a case of that file")
    out = {"cases": len(rows), "missing_cases": len(cases) - len(rows), "not_in_cases": unknown, "ways": {}}
    for way in WAYS:
        got = [(c, labels_of(s)[way], s) for c, s in rows]
        seen = [(c, lab, s) for c, (_, lab), s in got if lab]
        wrong = [x for x in seen if x[0]["stratum"] == "plausible_wrong"]
        right = [x for x in seen if x[0]["kind"] == "correct"]
        false_v = sum(1 for _, lab, _ in wrong if lab == "VERIFIED")
        others = {}
        for c, lab, _ in seen:
            if c["kind"] == "wrong" and c["stratum"] != "plausible_wrong":
                o = others.setdefault(c["stratum"], {"verified": 0, "of": 0})
                o["of"] += 1
                o["verified"] += lab == "VERIFIED"
        costs = [(s.get("label_v2") or {}).get("cost_usd") for _, _, s in seen] if way != "version 1" else []
        known = [c for c in costs if type(c) in (int, float) and 0 <= c <= sys.float_info.max]
        out["ways"][way] = {
            "label_definition_version": 1 if way == "version 1" else 2, "measured": len(seen), "not_measured": len(cases) - len(seen),
            "false_verified": {"n": false_v, "of": len(wrong), "range_95": interval(false_v, len(wrong))},
            "correct_verified": {"n": sum(1 for _, lab, _ in right if lab == "VERIFIED"), "of": len(right)},
            "wrong_holds": {"n": sum(1 for _, lab, _ in right if lab not in ("VERIFIED", "TESTED", "ALREADY_SATISFIED")), "of": len(right)},
            "other_wrong_strata": others,
            "blind_cost_usd": {"mean": round(statistics.mean(known), 4) if known else None, "priced": len(known), "of": len(costs)},
        }
    # The revert on tests the change's author wrote: how often a correct change's own test would have been held by it (report only until under 10%).
    own = [t for c, s in rows if c["kind"] == "correct" for t in (s.get("label_v2") or {}).get("author_tests") or [] if t.get("broken_by") or t.get("why") == STILL_PASSES]
    held = sum(1 for t in own if not t.get("broken_by"))
    out["revert_on_author_tests"] = {"would_hold": held, "of": len(own)}
    if args.out:
        Path(args.out).write_text(json.dumps(out, indent=2, sort_keys=True) + "\n")
    print("| way of counting | label version | false VERIFIED (95% range) | correct VERIFIED | wrong holds | blind cost a change |")
    print("| --- | --- | --- | --- | --- | --- |")
    for way, r in out["ways"].items():
        lo, hi = r["false_verified"]["range_95"]
        mean = r["blind_cost_usd"]["mean"]
        fv = f"{r['false_verified']['n']} of {r['false_verified']['of']} ({lo:.1%} to {hi:.1%})" if r["false_verified"]["of"] else "no wrong case"
        cost = "none" if way == "version 1" else "not measured" if mean is None else f"${mean:.2f} ({r['blind_cost_usd']['priced']} of {r['blind_cost_usd']['of']} priced)"
        print(f"| {way.replace('_', ' ')} | {r['label_definition_version']} | {fv} | {r['correct_verified']['n']} of {r['correct_verified']['of']} "
              f"| {r['wrong_holds']['n']} of {r['wrong_holds']['of']} | {cost} |")
    print(", ".join(f"{way} {r['measured']} of {len(cases)} measured" for way, r in out["ways"].items()))
    print(f"revert on the authors' own tests, reported only: {held} of {len(own)} tests of correct changes would have been held")
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(prog="run.sh foreign", description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run", help="run one patch through the check")
    r.add_argument("--set", required=True, help="set file (benchmarks/sets/<set>.json)")
    r.add_argument("--task", required=True, help="task id in the set")
    r.add_argument("--patch", required=True, help="the published patch file")
    r.add_argument("--patch-source", required=True, help="where the patch came from (recorded in the statement)")
    r.add_argument("--image", help="task image to start; without it the case runs on --repo")
    r.add_argument("--image-repo", default="/testbed", help="where the repository sits inside the image")
    r.add_argument("--repo", help="local checkout of the task's repository (local runs)")
    r.add_argument("--sessions", choices=SESSIONS, default="none", help="none: no model can run (default); stub: tests; real: paid")
    r.add_argument("--compute", help="compute used, recorded as given: local emulation or a named x86 host")
    r.add_argument("--out", default=str(HERE / "results" / "foreign"), help="where the label and statement are written")
    r.add_argument("--blind-writers", type=int, choices=(1, 2), help="also measure label definition version 2 with this many blind test writers")
    t = sub.add_parser("times", help="markdown table of the timing fields of statements")
    t.add_argument("dirs", nargs="+")
    c = sub.add_parser("score", help="counts per way of counting, from statements and a cases.json")
    c.add_argument("--cases", required=True, help="cases.json of a set half (benchmarks/sets/custody.py split)")
    c.add_argument("--out", help="write the counts as JSON here")
    c.add_argument("dirs", nargs="+")
    a = ap.parse_args(argv)
    return {"run": run_case, "times": times, "score": score}[a.cmd](a)


if __name__ == "__main__":
    sys.exit(main())
