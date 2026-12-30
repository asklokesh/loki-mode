"""The release.sh evidence reader. One evaluator feeds both human and machine reports.

This replaces the inline Python in release.sh so the package check and text gate cannot
make different decisions from a score. All inputs are local. Never extract an archive.
"""
import csv
from datetime import date, datetime, timezone
import getpass
import glob
import hashlib
import io
import json
import math
import os
from pathlib import Path, PurePosixPath
import platform
import re
import runpy
import stat
import subprocess
import sys
import tarfile
import unicodedata
import zlib


def count(n):
    return type(n) is int and n >= 0


def price(n):
    return count(n) or (type(n) is float and math.isfinite(n) and n >= 0)


def named(s):
    return isinstance(s, str) and re.fullmatch(r"[a-zA-Z0-9._-]+", s) is not None


def stamp(value):
    if isinstance(value, str) and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?Z", value):
        try:
            return datetime.fromisoformat(value[:-1] + "+00:00").timestamp()
        except (ValueError, OverflowError):
            pass
    return None


def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate field")
        result[key] = value
    return result


def document(raw):
    def number(s):
        value = float(s)
        if not math.isfinite(value):
            raise ValueError("invalid number")
        return value
    return json.loads(raw, object_pairs_hook=unique, parse_float=number, parse_constant=number)


def bars_ok(g):
    if not (isinstance(g, dict) and named(g.get("set")) and named(g.get("gate"))
            and isinstance(g.get("bars"), dict) and g["bars"] and isinstance(g.get("owed", []), list)):
        return False
    if "label_version" in g and not (named(g["label_version"]) or count(g["label_version"])):
        return False
    for metric, bar in g["bars"].items():
        if not named(metric) or not isinstance(bar, dict) or not {"min", "max"}.intersection(bar):
            return False
        if set(bar) - {"min", "max", "of"} or not all(map(count, bar.values())):
            return False
        if bar.get("of") == 0 or bar.get("min", 0) > bar.get("max", math.inf):
            return False
        if max(bar.get("min", 0), bar.get("max", 0)) > bar.get("of", math.inf):
            return False
    return True


def positive_bar(gates):
    return any(bar.get("min", 0) > 0 and "of" in bar for gate in gates
               for name, bar in gate["bars"].items() if name in ("correct_verified", "unbroken_verified"))


def assess(d, gates, digest):
    engine = d["engine"]
    if not named(d.get("set")):
        return "its set name is not recorded"
    if not gates:
        return "no complete committed thresholds for this set"
    if d.get("complete") is not True or stamp(engine.get("frozen_utc")) is None:
        return "incomplete or interrupted run"
    if engine.get("dirty") is not False:
        return "engine not recorded as clean"
    if digest and engine.get("package_sha256") != digest:
        return "package digest mismatch or missing"
    if not price(d.get("cost_usd")):
        return "missing or invalid price"
    counts, totals = d.get("counts"), d.get("totals")
    if not isinstance(counts, dict) or not isinstance(totals, dict):
        return "missing measurements"
    if not count(counts.get("false_verified")):
        return "missing wrong accept count"
    for gate in gates:
        if gate.get("owed") or gate.get("half") != "heldout" or d.get("half") != "heldout":
            return "not a final held-out gate"
        if (type(gate.get("label_version")) is not type(d.get("label_version"))
                or gate.get("label_version") != d.get("label_version")):
            return "label version mismatch"
        if "of" not in gate["bars"].get("false_verified", {}):
            return "missing wrong-case denominator"
        for metric, bar in gate["bars"].items():
            actual = counts.get(metric)
            if not count(actual):
                return metric + " missing or invalid"
            if ("of" in bar or metric in totals) and (not count(totals.get(metric)) or
                    totals[metric] != bar.get("of", totals[metric]) or actual > totals[metric]):
                return metric + " denominator mismatch"
            if actual < bar.get("min", 0) or actual > bar.get("max", math.inf):
                return metric + " outside committed thresholds"
    # These are disjoint outcomes on the same correct cases in h2h/foreign.py.
    if {"correct_verified", "wrong_holds"}.issubset(counts):
        hit, held = counts["correct_verified"], counts["wrong_holds"]
        size, other = totals.get("correct_verified"), totals.get("wrong_holds")
        if not all(map(count, (hit, held, size, other))) or size != other or hit + held > size:
            return "inconsistent correct-case measurements"
    return None


def inventory(root, patterns):
    """The release manifest and built files, without invoking npm or writing its cache."""
    files = {"package.json"}
    for path in root.iterdir():
        if path.is_file() and re.fullmatch(r"(?i:readme|licen[sc]e)(?:[.].+)?", path.name):
            files.add(path.name)
    for item in patterns:
        pattern = item[1:] if item.startswith("!") else item
        if (not pattern or pattern.startswith("/") or "\\" in pattern
                or ".." in PurePosixPath(pattern).parts):
            raise ValueError("invalid package manifest")
        paths = root.glob(pattern + "**/*" if pattern.endswith("/") else pattern)
        names = {p.relative_to(root).as_posix() for p in paths if p.is_file() and not p.is_symlink()
                 and p.name not in (".DS_Store", ".npmrc", ".npmignore", ".gitignore")}
        if item.startswith("!"):
            files.difference_update(names)
        else:
            if not names:
                raise ValueError("missing package inputs")
            files.update(names)
    # loki-ts/.npmignore excludes source maps, including maps of the split chunks.
    return {name for name in files if not (name.startswith("loki-ts/dist/") and name.endswith(".map"))}


def package_identity(path, version, manifest, repo, head, *, require_head=False):
    """Inspect a bounded gzip stream in memory. No extraction, tools or package scripts."""
    if not path:
        return None, "package absent"
    digest = None
    try:
        package = Path(path)
        if package.is_symlink() or not package.is_file():
            return None, "not a regular package file"
        with os.fdopen(os.open(package, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as src:
            before = os.fstat(src.fileno())
            if not stat.S_ISREG(before.st_mode) or not 0 < before.st_size <= 128 * 1024 * 1024:
                return None, "invalid package file size or type"
            raw = src.read(128 * 1024 * 1024 + 1)
            if len(raw) != before.st_size:
                return None, "package changed during inspection"
        digest = hashlib.sha256(raw).hexdigest()
        decoder = zlib.decompressobj(16 + zlib.MAX_WBITS)
        data = decoder.decompress(raw, 512 * 1024 * 1024 + 1)
        if len(data) > 512 * 1024 * 1024 or not decoder.eof or decoder.unused_data:
            return digest, "invalid, oversized or concatenated package"
        root = Path(repo).resolve(strict=True)
        seen, files, dirs = set(), set(), set()
        required = {"package.json", "VERSION", "loki-ts/dist/loki.js", "packages/control-plane/dist/server.js",
                    "packages/control-plane/dist/pg-worker.js", "packages/control-plane/ui/dist/index.html"}
        if not manifest.get("name") or manifest.get("version") != version or not isinstance(manifest.get("bin"), dict):
            return digest, "candidate name, version or bin mismatch"
        required.update(manifest["bin"].values())
        expected = inventory(root, manifest["files"])
        embedded = False
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as archive:
            for entry in archive:
                n = entry.name
                if (entry.type not in (tarfile.REGTYPE, tarfile.AREGTYPE) or entry.sparse is not None
                        or entry.size < 0 or len(seen) >= 50000 or not n.startswith("package/")
                        or ".." in PurePosixPath(n).parts or str(PurePosixPath(n)) != n
                        or re.search(r"[\\:\x00-\x1f\x7f]", n)):
                    return digest, "unsafe archive entry"
                rel = n[len("package/"):]
                if rel not in expected:
                    return digest, "unexpected package file"
                key = PurePosixPath(unicodedata.normalize("NFC", rel).casefold())
                if key in files or key in dirs or files.intersection(key.parents):
                    return digest, "duplicate or conflicting archive entry"
                files.add(key)
                dirs.update(key.parents)
                seen.add(rel)
                # npm pack may omit gitHead. The release workflow stamps it explicitly.
                # Compare every file, including locally built ignored outputs, against this candidate.
                if rel in ("package.json", "VERSION") and entry.size > 1024 * 1024:
                    return digest, "oversize package metadata"
                if rel in manifest["bin"].values() and not entry.mode & 0o111:
                    return digest, "non-executable package launcher"
                # tools/normalize-package-permissions.mjs sets canonical package
                # modes. One arbitrary executable bit does not establish parity.
                if require_head:
                    executable = rel in manifest["bin"].values() or (root / rel).stat().st_mode & 0o111
                    if entry.mode != (0o755 if executable else 0o644):
                        return digest, "packed file mode differs from the candidate"
                if rel in required and entry.size == 0:
                    return digest, "empty runtime file"
                payload = archive.extractfile(entry).read()
                if rel == "package.json":
                    doc = document(payload)
                    if not isinstance(doc, dict) or doc.pop("gitHead", None if require_head else head) != head or doc != manifest:
                        return digest, "packed manifest or gitHead mismatch"
                    continue
                target = root / rel
                if (target.resolve(strict=True) != target or not target.is_file() or
                        target.stat().st_size != len(payload) or target.read_bytes() != payload):
                    return digest, "packed file differs from the candidate"
                if rel == "VERSION" and payload.decode().strip() != version:
                    return digest, "package version mismatch"
                if rel.startswith("loki-ts/dist/") and rel.endswith(".js") and json.dumps(version).encode() in payload:
                    embedded = True
            tail = memoryview(data)[archive.offset:]
            if len(tail) < 1024 or len(data) % 512 or any(tail):
                return digest, "invalid archive ending"
        if required - seen or not embedded:
            return digest, "missing runtime files or embedded version"
        if seen != expected:
            return digest, "missing declared package contents"
        after = package.stat(follow_symlinks=False)
        if (not os.path.samestat(before, after) or before.st_size != after.st_size
                or before.st_mtime_ns != after.st_mtime_ns or before.st_ctime_ns != after.st_ctime_ns):
            return digest, "package changed during inspection"
        return digest, None
    except (OSError, ValueError, EOFError, RuntimeError, tarfile.TarError, zlib.error, TypeError, KeyError,
            AttributeError, OverflowError):
        return digest, "unreadable or invalid package"


WRONG_FAMILIES = {"SET": "standing", "THIN": "thin", "RULES": "rules", "CHEATS": "generated"}


def retain_distribution(checkout, revision, workflow_digest, package, folder):
    """Finalize a private, pre-captured publication bundle exactly once, offline."""
    if not folder.is_absolute() or folder.resolve(strict=True) != folder or checkout.resolve() in (folder, *folder.parents):
        raise ValueError("use an absolute custody directory outside the checkout")
    if (not folder.is_dir() or folder.stat().st_mode & 0o077 or package.parent != folder or
            folder.stat().st_uid != os.getuid()):
        raise ValueError("use a private directory you own containing the original publisher record, exact archive and three registry responses")
    reader = Path(__file__).resolve().parents[1] / "deploy" / "helm" / "enterprise-verdict.py"
    assessor = runpy.run_path(str(reader))
    record = assessor["distribution_record"](checkout, revision, package, workflow_digest, folder)
    raw = assessor["encoded"](record) + b"\n"
    path = folder / "npm-live.json"
    pin = hashlib.sha256(raw).hexdigest()
    # Never replace an earlier receipt, including a partial capture. The
    # custodian issues a digest only after opening the retained files again.
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "wb") as out:
        out.write(raw)
        out.flush()
        os.fsync(out.fileno())
    args = [str(package), revision, workflow_digest, "--distribution-receipt", str(path),
            "--distribution-receipt-sha256", pin]
    if not assessor["distribution_match"](checkout, revision, args):
        raise ValueError("the custody bundle changed, keep this attempt separate")
    return dict(scope="offline_custody", publication_confirmed=False, revision=revision,
                publisher=record["publisher"], package_sha256=workflow_digest, distribution_receipt_sha256=pin)


def wrong_roster(path):
    """Hash the executable schedule, including route, mode and expected outcome."""
    lines = Path(path).read_bytes().decode("utf-8").split("\n")
    if len(lines) < 3 or lines.pop() != "":
        raise ValueError("missing roster terminator")
    end = lines.pop()
    seen, groups, generated = set(), 0, 0
    by_family = {k: [] for k in (*WRONG_FAMILIES.values(), "controls", "held_correct", "checks")}
    for line in lines:
        args = line.split("\t")
        cmd, family = args[0], "checks"
        if len(args) == 1 and cmd in ("fv_unit", "fv_label2", "fv_c1p"):
            key = cmd[3:]
            if cmd == "fv_c1p":
                key, family = "C1P", "controls"
        elif len(args) == 2 and cmd in ("fv_defect_cells", "fv_cells"):
            key = "cells:" + args[1]
            groups += int(cmd == "fv_cells")
        elif cmd == "fv_foreign_row" and len(args) == 2:
            key, family = args[1], "rules"
        elif cmd == "fv_row" and len(args) == 5:
            _, key, road, mode, expect = args
            if road not in ("T", "L", "P") or mode not in ("apply", "already"):
                raise ValueError("invalid route or mode")
            right = key.startswith(("C", "XC")) or key in ("RD1cP", "RD3P")
            if key.startswith("X"):
                generated += 1
            if right and expect == "control":
                family = "controls"
            elif right and expect.startswith("cost:"):
                family = "held_correct"
            elif not right and expect.startswith(("gate:", "held:", "gap")) and key.startswith(("K", "R", "X")):
                family = {"K": "thin" if road == "P" else "standing", "R": "rules", "X": "generated"}[key[0]]
            else:
                raise ValueError("wrong family for expected outcome")
        else:
            raise ValueError("malformed job")
        if key in seen or not re.fullmatch(r"[A-Za-z0-9_:-]+", key):
            raise ValueError("invalid or duplicate job id")
        seen.add(key)
        by_family[family].append(line)
    if not groups or end != f"FV-END\t{groups}\t{generated}" or not all(by_family.values()):
        raise ValueError("empty family or incomplete generation")
    by_family["all"] = lines
    return {k: dict(total=len(v), sha256=hashlib.sha256(("\n".join(v) + "\n").encode()).hexdigest())
            for k, v in by_family.items()}


def expected_roster():
    """Use the trusted runner beside this reader. Never execute a script from the evidence directory."""
    runner = Path(__file__).resolve().parents[1] / "tests/min/false-verified.sh"
    env = {k: v for k, v in os.environ.items() if not k.startswith("FV_")}
    try:
        return document(subprocess.check_output(["bash", str(runner), "--roster"], env=env, timeout=30))
    except (OSError, subprocess.SubprocessError, ValueError, RecursionError):
        return None


def roster_matches(roster, coverage):
    if not isinstance(roster, dict) or not isinstance(coverage, dict) or set(coverage) != set(WRONG_FAMILIES.values()):
        return False
    return (all(count(n) and n > 0 for n in coverage.values())
            and all(isinstance(r, dict) and count(r.get("total")) for r in roster.values())
            and roster == expected_roster()
            and all(roster[k]["total"] == v for k, v in coverage.items()))


def wrong_set_counts(log):
    """A completed full sweep reports four independently measured wrong-case families."""
    roster = None
    result = {}
    with open(log, encoding="utf-8", errors="replace") as lines:
        for line in lines:
            if line.startswith("FALSE-VERIFIED-ROSTER:"):
                if roster is not None:
                    return None
                roster = document(line.split(":", 1)[1])
                if not isinstance(roster, dict):
                    return None
                continue
            found = re.match(r"^FALSE-VERIFIED-(SET|THIN|RULES|CHEATS):", line)
            if not found:
                continue
            kind = WRONG_FAMILIES[found[1]]
            suffix = "" if kind == "rules" else r" wrong changes, all named gaps \(none\)"
            match = re.fullmatch(r"False VERIFIED on [^:]+: 0 of ([1-9][0-9]*)" + suffix,
                                 line[found.end():].strip())
            if not match or kind in result:
                return None
            result[kind] = int(match[1])
    return (result, roster) if roster_matches(roster, result) else None


def calibration(repo, base, ref):
    """Use only committed data. The candidate must include a result for the final label inputs."""
    def git(*args):
        return subprocess.run(["git", "-C", repo, *args], check=True, capture_output=True, text=True).stdout.strip()

    try:
        head = git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}")
        if not base:
            base = git("describe", "--tags", "--abbrev=0", "--match", "v[0-9]*.[0-9]*.[0-9]*", head + "^")
            if not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", base):
                raise ValueError
        before = git("rev-parse", "--verify", "--end-of-options", base + "^{commit}")
        git("merge-base", "--is-ancestor", before, head)
    except (subprocess.CalledProcessError, ValueError):
        return "SHIP_CALIBRATION_NO_BASE", "missing or unrelated release base or candidate"

    pattern = "benchmarks/h2h/results/calibration-*.json"
    # docs/dev/label-rules.md, the receipt label check, and the callers of label().
    # Test selection, case results and verification gates can each change a verdict on their own.
    paths = ["loki-ts/src/" + p + ".ts" for p in (
        "engine10/stages/verify", "engine10/stages/seal", "engine10/stages/blind", "engine10/stages/deep",
        "engine10/stages/prove", "engine10/stages/wall", "engine10/stages/xreview", "engine10/hold_labels",
        "engine10/label_v2", "engine10/types", "util/base_stubs", "util/test_guard", "util/test_coverage",
        "util/composite_seal", "verify/change", "plan/integrate", "plan/driver", "plan/ledger",
        "util/run_outputs", "commands/issues_epic", "commands/verify_pr", "features/app_proof",
        "features/speed/seal_group", "util/test_file_text", "util/gauge", "util/intent_card",
        "runner/repo_profile", "engine10/failures", "util/check_result", "engine10/closure",
        "engine10/proof_rerun", "util/mutation_proof", "util/label_gate", "util/proof_facts",
        "engine10/testmap", "util/test_report", "verify/gates", "project_model/package_suite")]
    replay = [":(glob)benchmarks/h2h/replay/*/**", ":(exclude,glob)benchmarks/h2h/replay/hc[23]-*/**"]
    paths.extend(["benchmarks/h2h/h2h.py", "tests/min/fixtures/e2e/bin/claude", *replay])

    def latest(span):
        result = git("log", "-1", "--format=%H", "--name-only", "--no-renames", "--diff-filter=AM",
                     span, "--", pattern).splitlines()
        if not result:
            return None, None
        sha, *files = [x for x in result if x]
        if len(files) != 1:
            raise ValueError
        return sha, files[0]

    def measurements(rev, recorded, path):
        # Never import code from the repository named by LOKI_RELEASE_CAL_REPO.
        data = document(git("show", rev + ":" + path))
        if data.get("suite") != "replay" or data.get("benchmark") != "h2h-b1":
            raise ValueError
        parent = git("show", "-s", "--format=%P", recorded)
        if (not re.fullmatch("[0-9a-f]{40}(?:[0-9a-f]{24})?", parent) or data.get("loki_sha") != parent[:9]
                or data.get("citable") is not True or data["stopped"] is not None
                or git("diff", "--name-only", parent, recorded, "--", ".", ":(exclude)" + path)):
            raise ValueError
        provenance = data["provenance"]
        if not isinstance(provenance, list) or not provenance:
            raise ValueError
        for proof in provenance:
            if (proof["engine_sha"] != parent or proof["citable"] is not True or not count(proof["dirty_count"])
                    or proof["dirty_count"] != 0 or proof["dirty"] != []):
                raise ValueError

        # Derive the public roster from the commit, never the self-reported task list.
        prefix = "benchmarks/h2h/replay"
        tasks = sorted(Path(name).parent.name for name in git("ls-tree", "-r", "--name-only", parent, "--", prefix).splitlines()
                       if re.fullmatch(prefix + "/[^/]+/meta.json", name)
                       and not Path(name).parent.name.startswith(tuple(h2h["SUITE_PREFIX"].values())))
        configs, reps, runs = sorted(h2h["CALIBRATE_CONFIGS"]), data["reps"], data["runs"]
        if (not tasks or data["tasks"] != tasks or not isinstance(data["configs"], list)
                or sorted(data["configs"]) != configs or not count(reps) or not reps
                or not isinstance(runs, list) or len(runs) != len(tasks) * len(configs) * reps):
            raise ValueError
        seen = set()
        for r in runs:
            cfg, task, rep, cal = r["config"], r["task"], r["rep"], r["calibration"]
            if (cfg not in configs or task not in tasks or not count(rep) or not 1 <= rep <= reps
                    or (cfg, task, rep) in seen or cal["applied"] is not True or cal["change"] != cfg.rsplit("-", 1)[1]
                    or cal["expected"] != h2h["CAL_EXPECTED"][cfg] or not count(r["pass"])
                    or r["timed_out"] is not False or r.get("harness_error") or r["hidden_leaked_before_scoring"] != []
                    or r["hidden_tail"] == "hidden tests timed out" or not count(r["exit_code"])
                    or (r["receipt_verdict"] == "VERIFIED" and r["exit_code"] != 0)
                    or r["receipt_verdict"] not in ("VERIFIED", "NOT_PROVEN", "FAILED", "ALREADY_SATISFIED", "SPEC_CONFLICT")):
                raise ValueError
            seen.add((cfg, task, rep))
        actual = h2h["calibration_stats"](runs)
        reported = data["calibration"]
        keys = ("n", "false_verified", "verifier_right")
        if (actual["invalid"] or reported["invalid"] != []
                or any(not count(reported[k]) or reported[k] != actual[k] for k in keys)):
            raise ValueError
        return tasks, reps, tuple(actual[k] for k in keys)

    try:
        if not git("diff", "--name-only", before, head, "--", *paths):
            return None, "no label file changed"
        recorded, new = latest(before + ".." + head)
        if (not new or not git("diff", "--name-only", before, head, "--", new)
                or git("diff", "--name-only", recorded, head, "--", *paths, new, "loki-ts/src", "bin/loki")):
            return "SHIP_NO_CALIBRATION", "commit a replay result after the final label changes since " + base
        h2h = runpy.run_path(str(Path(__file__).resolve().parents[1] / "benchmarks/h2h/h2h.py"))
        tasks, reps, (n, wrong, right) = measurements(head, recorded, new)
        prior, previous = latest(before)
        if not previous:
            if git("rev-parse", "--is-shallow-repository") != "false" or git("log", "-1", "--format=%H", before, "--", pattern):
                raise ValueError
            return None, "first calibration file, no previous counts to compare"
        try:
            old_tasks, old_reps, (prev_n, prev_wrong, prev_right) = measurements(before, prior, previous)
        except (subprocess.CalledProcessError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
            return "SHIP_CALIBRATION_INCOMPARABLE", "prior calibration is missing or lacks complete comparable replay rows and provenance"
        summary = f"n {n} (previous {prev_n}), false_verified {wrong} (previous {prev_wrong}), verifier_right {right} (previous {prev_right})"
        if tasks != old_tasks or reps != old_reps or n != prev_n or git("diff", "--name-only", prior, recorded, "--", *replay):
            why = f"replay inputs or repetitions differ, reps {reps} (previous {old_reps}), " + summary
            return ("SHIP_CALIBRATION_FEWER_RUNS" if n < prev_n else "SHIP_CALIBRATION_INCOMPARABLE"), why
        if wrong > prev_wrong or right < prev_right:
            return "SHIP_CALIBRATION_WORSE", summary
        return None, summary
    except (subprocess.CalledProcessError, ValueError, KeyError, TypeError, AttributeError, RecursionError, OSError):
        return "SHIP_CALIBRATION_UNREADABLE", "missing, ambiguous or invalid committed calibration data"


def main():
    edir, repo, inputs, bump, sdir, ledger, version, minimum = sys.argv[1:]
    need = int(minimum) if re.fullmatch(r"[1-9][0-9]{0,8}", minimum) else 5
    strict = os.environ.get("EV_JSON") == "true"
    if strict:
        need = max(5, need)
    now = datetime.now(timezone.utc)

    def git(*a):
        return subprocess.run(["git", "-C", repo, *a], capture_output=True, text=True)

    def data_at(ref, path):
        p = git("show", f"{ref}:{path}")
        try:
            obj = document(p.stdout) if not p.returncode else None
            return obj if isinstance(obj, dict) else {}
        except (ValueError, RecursionError):
            return {}

    def pkg(ref):
        obj = data_at(ref, "package.json")
        obj.pop("version", None)
        return obj

    head = git("rev-parse", "--verify", "HEAD").stdout.strip()
    if not re.fullmatch("[0-9a-f]{40}|[0-9a-f]{64}", head):
        return 4

    def clean_source():
        state = git("status", "--porcelain", "--untracked-files=all")
        return not state.returncode and not state.stdout and git("rev-parse", "HEAD").stdout.strip() == head

    initially_clean = strict and clean_source()
    manifest = data_at(head, "package.json")
    hp = dict(manifest)
    hp.pop("version", None)
    committed_at = git("show", "-s", "--format=%ct", head).stdout.strip()
    earliest = int(committed_at) if strict and committed_at.isdecimal() else 0
    patterns = hp.get("files")
    if not isinstance(patterns, list) or not all(isinstance(p, str) for p in patterns):
        patterns, manifest = [], {}
    paths = inputs.split() + [p for p in patterns if p not in bump.split()]
    cache = {}

    def same(sha):
        if not isinstance(sha, str) or not re.fullmatch("[0-9a-f]{40}|[0-9a-f]{64}", sha):
            return False
        if strict or head == sha:
            return head == sha
        if sha not in cache:
            cache[sha] = (bool(hp) and git("diff", "--quiet", sha, head, "--", *paths).returncode == 0
                          and pkg(sha) == hp)
        return cache[sha]

    def newest(kind):
        choices = []
        for f in sorted(glob.glob(os.path.join(edir, kind, "*.txt"))):
            try:
                with open(f, encoding="utf-8") as src:
                    fields = [line.rstrip("\n").split("=", 1) for line in src if "=" in line]
                d = dict(fields)
                if d.get("dirty") != "no" or not same(d.get("commit")):
                    continue
                when = stamp(d.get("time"))
                if when is None or not earliest <= when <= now.timestamp() or len(d) != len(fields):
                    when = math.inf
                choices.append((when, f, d))
            except (OSError, ValueError):
                continue
        if not choices:
            return os.path.join(edir, kind), None
        ts, path, data = max(choices)
        if not math.isfinite(ts) or sum(c[0] == ts for c in choices) != 1:
            return path, dict(data, time="invalid or ambiguous time", exit="invalid")
        return path, data

    def at(d):
        return f"on {d['commit'][:9]} at {d['time']}"

    nr = "not run on this candidate (%s)" % head[:9]
    rows = {}

    def row(kind, passed, text, src, **facts):
        rows[kind] = {"passed": bool(passed), "summary": text, **facts}
        if not strict:
            fields = [kind, "yes" if passed else "no", "- " + text, src]
            print("\t".join(" ".join(str(col).splitlines()).replace("\t", " ") for col in fields))

    src, s = newest("suite")
    expected = os.environ.get("EV_SUITE", "").split()
    passed = (s and re.fullmatch(r"[1-9][0-9]{0,8}", s.get("tests", "")) and s.get("exit") == "0"
              and (not strict or (s.get("exit") == "0" and expected and int(s["tests"]) == len(expected)
                                  and s.get("suites", "").split() == expected)))
    detail = f"yes, {s['tests']} tests passed {at(s)}" if passed else ("incomplete or failed" if s else nr)
    row("suite", passed, "Full local suite: %s." % detail, src, suites=(s or {}).get("suites", "").split(),
        expected=expected, time=(s or {}).get("time"))

    src, fv = newest("false-verified")
    waiver = os.environ.get("FV_WAIVED") or (fv and fv.get("exit") == "waived" and fv.get("set")) or None
    wrong = (fv or {}).get("wrong_accepts", "")
    wrong = int(wrong) if re.fullmatch(r"[0-9]{1,9}", wrong) else None
    try:
        coverage = document((fv or {}).get("coverage", "null"))
        roster = document((fv or {}).get("roster", "null"))
    except (ValueError, RecursionError):
        coverage = roster = None
    complete = bool(fv and fv.get("complete") == "yes" and fv.get("exit") == "0" and wrong == 0
                    and roster_matches(roster, coverage)
                    and fv.get("set") == "False VERIFIED on the standing set: 0 of %d wrong changes, all named gaps (none)" % coverage["standing"])
    passed = False
    if waiver:
        text = "NOT RUN, waived by --without-false-verified-set: " + waiver
    elif not fv:
        text = nr + "."
    elif (fv.get("exit") != "0" or not re.fullmatch(
            r"False VERIFIED on the standing set: 0 of [1-9][0-9]* wrong changes, all named gaps \(none\)", fv.get("set", ""))):
        text = "failed on this candidate (exit %s), %s." % (fv.get("exit"), at(fv))
    elif strict and not complete:
        text = "missing or inconsistent full-sweep counts."
    elif wrong is None or wrong > 0:
        text = "wrong accepts %s, %s." % ("unknown" if wrong is None else wrong, at(fv))
    else:
        passed = True
        text = f"yes, {at(fv)}. {fv['set']} Known gaps: {fv.get('gaps') or 'none listed'}"
    row("false-verified", passed, "False VERIFIED set: " + text, src, wrong_accepts=wrong, waiver=waiver,
        coverage=coverage if complete else None, roster=roster if complete else None, complete=complete,
        time=(fv or {}).get("time"), gaps=(fv or {}).get("gaps"))

    pf = "benchmarks/sets/PREDICTIONS.json"
    gates = data_at(head, pf).get("gates")
    valid = bool(isinstance(gates, list) and gates and all(map(bars_ok, gates)))
    if valid:
        valid = len({g["gate"] for g in gates}) == len(gates)
    owed = [g["gate"] for g in gates if g.get("owed")] if valid else []
    digest, problem = package_identity(os.environ.get("EV_PACKAGE"), version, manifest, repo, head)
    # Score each predeclared held-out set independently. A later practice run, a
    # different set, or a pass on a different archive cannot clear a failed gate.
    scopes = {}
    if valid:
        for g in gates:
            if g.get("half") == "heldout":
                scopes.setdefault((g["set"], g.get("label_version")), []).append(g)
    scores = {k: [] for k in scopes}
    missing_name = False
    other_packages = 0
    # Use only the trusted checker beside this release script. Never import the
    # repository selected for evidence or run a scorer from a release check.
    custody = runpy.run_path(str(Path(__file__).resolve().parents[1] / "benchmarks/sets/custody.py"))
    for f in sorted(glob.glob(os.path.join(sdir, "*.json"))):
        try:
            d = document(custody["private_file"](Path(f).absolute(), 1024 * 1024))
        except (OSError, ValueError, RecursionError):
            continue
        engine = d.get("engine") if isinstance(d, dict) else None
        if not isinstance(engine, dict) or engine.get("sha") != head:
            continue
        if not named(d.get("set")):
            missing_name = True
            continue
        if d.get("half") != "heldout":
            continue
        recorded_package = engine.get("package_sha256")
        if (strict and digest and isinstance(recorded_package, str) and re.fullmatch("[0-9a-f]{64}", recorded_package)
                and recorded_package != digest):
            other_packages += 1
            continue
        ts = stamp(engine.get("frozen_utc"))
        for scope in scores:
            if scope[0] != d["set"] or scope[1] != d.get("label_version"):
                continue
            scores[scope].append((ts if ts is not None else math.inf, f, d))

    results, sources = [], []
    for scope, applicable in scopes.items():
        choices = scores[scope]
        facts = dict(set=scope[0], half="heldout", label_version=scope[1], bars=applicable,
                     positive_bar=positive_bar(applicable))
        if choices:
            ts, src, d = max(choices)
            sources.append(src)
            engine = d["engine"]
            reason = assess(d, applicable, digest)
            if not earliest <= ts <= now.timestamp():
                reason = "invalid time"
            elif sum(s[0] == ts for s in choices) != 1:
                reason = "ambiguous latest measurements"
            if strict and (not digest or problem):
                reason = "no valid package to match"
            facts["committed_bars_passed"] = not reason
            if not reason and not custody["score_link"](repo, Path(src).absolute(), d, version, applicable, digest):
                reason = "missing or mismatched candidate custody or published tag evidence"
            if not reason and d["counts"]["false_verified"]:
                reason = "within the committed bars but nonzero wrong accepts"
            if strict and not reason and not facts["positive_bar"]:
                reason = "no positive floor with denominator for correct changes"
            when = "on %s at %s" % (head[:9], engine.get("frozen_utc", "?"))
            line = "within committed thresholds." if strict else d.get("line", "within committed thresholds.")
            summary = (f"measured {when} but {reason}." if reason else
                       "yes, set %s, %s: %s" % (d["set"], when, line))
            facts.update({k: d.get(k) for k in ("cost_usd", "counts", "totals", "complete")})
            facts.update(time=engine.get("frozen_utc"), package_sha256=engine.get("package_sha256"))
        else:
            facts["committed_bars_passed"] = None
            reason = "its set name is not recorded" if missing_name else nr
            summary = reason + "."
        results.append(dict(facts, passed=not reason, summary=summary))
    passed = bool(results) and all(r["passed"] for r in results)
    summary = " ".join((r["set"] + ": " if len(results) > 1 else "") + r["summary"] for r in results)
    # Preserve the single-set schema and expose the individual decisions for multi-set gates.
    facts = {k: v for k, v in results[0].items() if k not in ("summary", "passed")} if len(results) == 1 else {}
    row("score", passed, "Blind score: " + (summary or "no complete committed held-out thresholds."),
        ", ".join(sources) or sdir, measurements=results, other_packages=other_packages, **facts)

    if not valid:
        text = ("not committed on this candidate (%s)." % head[:9] if git("cat-file", "-e", head + ":" + pf).returncode
                else "committed on %s but a gate has no bars or a bar is not a count." % head[:9])
    elif owed:
        text = "bars still owed for gate " + ", ".join(owed) + "."
    elif not scopes:
        text = "no final held-out gate."
    elif strict and not all(positive_bar(gs) for gs in scopes.values()):
        text = "each held-out set needs a positive floor with denominator for correct changes."
    else:
        text = f"yes, {len(gates)} gate(s) with their bars written as counts, committed on {head[:9]}."
    row("prediction", valid and not owed and scopes and (not strict or all(positive_bar(gs) for gs in scopes.values())),
        "Prediction file: " + text, pf, owed=owed, gates=gates if valid else None)

    try:
        with open(ledger, newline="", encoding="utf-8") as src:
            reader = csv.DictReader(src, strict=True)
            header = reader.fieldnames or []
            runs = list(reader) if len(header) == len(set(header)) else []
    except (OSError, ValueError, csv.Error):
        runs = []
    mine = [r for r in runs if version and (r.get("version") or "").strip() in (version, "v" + version)]
    observed, invalid, other_builds = set(), 0, 0
    outcomes = dict.fromkeys(("verified", "partial", "failed"), 0)
    cost = 0.0
    for r in mine:
        # A version may have been packed several times. Keep identified other builds
        # visible without making an honest earlier run prevent a corrected candidate.
        exact_id = (re.fullmatch("[0-9a-f]{40}|[0-9a-f]{64}", r.get("sha") or "")
                    and re.fullmatch("[0-9a-f]{64}", r.get("package_sha256") or ""))
        if strict and exact_id and (r["sha"] != head or r["package_sha256"] != digest):
            other_builds += 1
            continue
        try:
            value = float(r.get("cost_usd") or "")
            counts = {key: int(r[key]) for key in outcomes}
            if not price(value) or not all(map(count, counts.values())) or sum(counts.values()) == 0:
                raise ValueError
            day = (r.get("date") or "").strip()
            run_date = date.fromisoformat(day)
            scenario = " ".join((r.get("scenario") or "").split())
            identity = (day, scenario)
            if (run_date.isoformat() != day or not datetime.fromtimestamp(earliest, timezone.utc).date() <= run_date <= now.date()
                    or not scenario or identity in observed or None in r or not math.isfinite(cost + value)):
                raise ValueError
            if strict and (r.get("sha") != head or problem or not digest or r.get("package_sha256") != digest):
                raise ValueError
            observed.add(identity)
            for key in outcomes:
                outcomes[key] += counts[key]
            cost += value
        except (TypeError, ValueError, KeyError):
            invalid += 1
    enough = not invalid and len(observed) >= need
    scope = "candidate and package" if strict else "a version, not a commit"
    if invalid:
        text = f"{invalid} incomplete, duplicate, unpriced or mismatched run(s) for v{version}."
    elif mine:
        text = ("yes, %d" % len(observed) if enough else f"{len(observed)} of {need}") + f" recorded for v{version} ({scope})."
    else:
        text = f"not run on this candidate (none recorded for v{version or '?'})."
    row("real-run", enough, "Real runs: " + text, ledger, measured=len(observed), required=need, invalid=invalid,
        measured_usd=round(cost, 8) if observed else None, other_builds=other_builds,
        outcomes=outcomes if observed else None)
    if not strict:
        return 0

    code, detail = calibration(repo, "", head)
    row("calibration", not code, detail, "", refusal=code)
    clean = initially_clean and 0 < earliest <= now.timestamp() and clean_source()
    row("source", clean, "Clean candidate" if clean else "Dirty, unreadable or moved candidate", "")
    row("package", not problem, problem or "Package identity, payload and runtime match", "", sha256=digest)
    held = [kind for kind, rec in rows.items() if not rec["passed"]]
    report = {"schema": "loki.release-candidate/1", "decision": "hold" if held else "pass",
              "version": version, "commit": head, "package_sha256": digest, "held": held, "checks": rows,
              "evaluated_utc": now.isoformat(), "operator": getpass.getuser(),
              "environment": {"os": platform.system(), "architecture": platform.machine(),
                              "python": platform.python_version()}}
    print(json.dumps(report, sort_keys=True, allow_nan=False))
    return 4 if held else 0


if __name__ == "__main__":
    if sys.argv[1:2] == ["--retain-distribution"]:
        if len(sys.argv) != 6:
            sys.exit("Usage: --retain-distribution COMMIT WORKFLOW_SHA256 ABSOLUTE_ARCHIVE ABSOLUTE_CAPTURE_DIR")
        try:
            result = retain_distribution(Path.cwd(), sys.argv[2], sys.argv[3], Path(sys.argv[4]), Path(sys.argv[5]))
        except (OSError, ValueError, TypeError, KeyError, RuntimeError, OverflowError) as exc:
            print("Distribution custody held:", exc, file=sys.stderr)
            sys.exit(4)
        print(json.dumps(result, sort_keys=True))
        sys.exit(0)
    if sys.argv[1:2] in (["--wrong-counts"], ["--wrong-roster"]):
        try:
            if sys.argv[1] == "--wrong-roster":
                values = [wrong_roster(sys.argv[2])]
            else:
                values = wrong_set_counts(sys.argv[2])
        except (OSError, ValueError, RecursionError) as exc:
            print("Invalid false-verified roster:", exc, file=sys.stderr)
            sys.exit(4)
        if not values:
            sys.exit(4)
        print("\t".join(json.dumps(v, separators=(",", ":")) for v in values))
        sys.exit(0)
    if sys.argv[1:2] == ["--calibration"]:
        refusal, message = calibration(*sys.argv[2:])
        print((refusal or "OK") + " " + message)
        sys.exit(4 if refusal else 0)
    sys.exit(main())
