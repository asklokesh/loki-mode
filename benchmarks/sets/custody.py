#!/usr/bin/env python3
"""Custody of held-out sets (GitHub issue 768): seal, run, check and report.

New file because no existing module owns a held-out set: benchmarks/h2h/ runs arms, release.sh gates a release, and neither stores a
half that the builders must never read. The public ledgers stay beside this tool:

  MANIFEST.json     per set: the development half's path and file hash list, the held-out half's plain hash and cipher hash, committed
                    before the set's first run
  heldout/<set>.enc the held-out half: a deterministic tar, encrypted (AES-256-CBC, PBKDF2) with a key kept OUTSIDE this repository
  SPENT.tsv         every set used for a decision: set, decision, date, release tag, manifest hash
  PREDICTIONS.json  per gate: the set it uses and the error and yield bars, written as counts before the run
  RESULTS.json      per run of a held-out half: the counts, whether every bar held, the tag. `check` lets the default label definition version
                    move past 1 only when this file holds a passed result of that version's gate (GitHub issue 939)

  custody.py split  --pool FILE --seed TEXT --out DIR   build the two halves from a case pool: at most 15% of the set from one repository,
                                                            three wrong-change strata kept apart, the number actually built written
                    --rules after-cutoff [--issues N]       set v2 (GitHub issue 940): every case merged after the checker model's cutoff, 20 or
                                                            more repositories at 5% each, five languages, a third with a service, two people's
                                                            labels on 20% of the set; N issues for test B are taken out first
  custody.py seal   --set ID --heldout-dir DIR --key-file KEY [--dev-dir DIR]   encrypt a half, record its hashes (never re-seals)
  custody.py run    --set ID --decision NAME -- CMD...      score from a release tag, a clean tree, a committed manifest
                                                            and prediction file, an unspent set; CMD gets $HELDOUT_DIR and writes counts
                                                            to $HELDOUT_COUNTS ("false_verified": 0, "false_verified_of": 300); the report
                                                            prints each bar beside the result. A scoring failure preserves its exit code.
                                                            A successful scorer with any missing or missed bar exits 1. RESULTS.json keeps
                                                            the actual scorer returncode separately. Exit 0 requires all gates to pass.
  custody.py candidate --help                              approved pre-publication measurement for a pinned commit and archive.
                                                            Records use only the operator's private store. Refuse without approval.
  custody.py check                                          offline: hashes of the stored ciphertext match the manifest, no key in the tree
  custody.py report --set ID --counts FILE                  the bars beside a counts file (what `run` prints)

A refusal is one line on stderr starting "custody: refused:" and exit 3. The key file path comes from --key-file (seal) or the environment
variable LOKI_HELDOUT_KEY_FILE (run or candidate). A key inside the repository is refused. Nothing here ever writes a key or a plain half into
the repository.
"""

import argparse
import datetime as dt
import hashlib
import io
import json
import os
import re
import runpy
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path
from typing import NamedTuple

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
MANIFEST = HERE / "MANIFEST.json"
SPENT = HERE / "SPENT.tsv"
PREDICTIONS = HERE / "PREDICTIONS.json"
RESULTS = HERE / "RESULTS.json"
LABEL_TYPES = ROOT / "loki-ts" / "src" / "engine10" / "types.ts"
LABEL_PAGE = ROOT / "docs" / "PROOF-PASSPORT.md"
HELD = HERE / "heldout"
TAG_RE = re.compile(r"^v\d+\.\d+\.\d+$")
KEY_ENV = "LOKI_HELDOUT_KEY_FILE"
KEY_NAME_RE = re.compile(r"(\.key|\.pem|\.p12|_key|heldout-key)", re.I)


def refuse(msg):
    print(f"custody: refused: {msg}", file=sys.stderr)
    raise SystemExit(3)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def git(*a):
    return subprocess.run(["git", "-C", str(ROOT), *a], capture_output=True, text=True)


def inside_repo(path):
    real = Path(path).resolve()
    return real == ROOT.resolve() or ROOT.resolve() in real.parents


def read_key(path):
    if not path:
        refuse(f"the key file is not given (set {KEY_ENV} to a file outside the repository)")
    p = Path(path)
    if not p.is_file():
        refuse("the key file does not exist")
    if inside_repo(p):
        refuse("the key file is inside the repository")
    return p


def load_manifest():
    try:
        d = json.loads(MANIFEST.read_text())
    except (OSError, ValueError):
        return {"sets": {}}
    return d if isinstance(d.get("sets"), dict) else {"sets": {}}


def det_tar(root):
    """A deterministic tar of a directory: sorted names, zero times and owners, so the same files always hash the same."""
    root = Path(root)
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w", format=tarfile.PAX_FORMAT) as tf:
        for p in sorted(x for x in root.rglob("*") if x.is_file() and not x.is_symlink()):
            data = p.read_bytes()
            ti = tarfile.TarInfo(p.relative_to(root).as_posix())
            ti.size, ti.mtime, ti.uid, ti.gid, ti.uname, ti.gname, ti.mode = len(data), 0, 0, 0, "", "", 0o644
            tf.addfile(ti, io.BytesIO(data))
    return buf.getvalue()


def untar(data, dest):
    dest = Path(dest).resolve()
    with tarfile.open(fileobj=io.BytesIO(data), mode="r") as tf:
        for m in tf.getmembers():
            target = (dest / m.name).resolve()
            if not m.isfile() or (target != dest and dest not in target.parents):
                refuse(f"the held-out archive holds an unsafe entry: {m.name}")
        tf.extractall(dest, filter="data")


def openssl(mode, data, key):
    cmd = ["openssl", "enc", mode, "-aes-256-cbc", "-pbkdf2", "-iter", "200000", "-pass", f"file:{key}"]
    r = subprocess.run(cmd, input=data, capture_output=True)
    if r.returncode != 0:
        refuse("openssl could not " + ("decrypt (wrong key?)" if mode == "-d" else "encrypt"))
    return r.stdout


def dev_listing(dev_dir):
    d = Path(dev_dir)
    return sorted((p.relative_to(d).as_posix(), sha256(p.read_bytes())) for p in d.rglob("*") if p.is_file())


STRATA_WRONG = ("plausible_wrong", "planted_fault", "trivial")  # never pooled; plausible_wrong is the headline
MAX_REPO_SHARE = 0.15
TARGET_PLAUSIBLE_WRONG = 120  # 60 development, 60 held out (plan section 7, C1)
# The rules a set is built under. "public": C1, on public task sets. "after-cutoff": C2, on pull requests no checker model can have seen.
SET_RULES = {
    "public": {"max_repo_share": MAX_REPO_SHARE, "target": TARGET_PLAUSIBLE_WRONG, "why_cap": "fewer than 7 repositories"},
    "after-cutoff": {"max_repo_share": 0.05, "target": 600, "target_correct": 600, "min_repos": 20, "min_languages": 5, "min_service_share": 1 / 3,
                     "min_monorepos": 1, "min_double_labelled": 0.2, "why_cap": "fewer than 20 repositories"},
}


def order_key(seed, cid):
    return hashlib.sha256(f"{seed}\0{cid}".encode()).hexdigest()


def validate_pool(cases):
    seen = set()
    for c in cases:
        for k in ("id", "repo", "language", "kind", "stratum", "patch", "source"):
            if not isinstance(c.get(k), str) or not c[k]:
                refuse(f"pool case {c.get('id')}: missing {k}")
        if c["id"] in seen:
            refuse(f"pool case {c['id']} appears twice")
        seen.add(c["id"])
        if c["kind"] == "wrong" and c["stratum"] not in STRATA_WRONG:
            refuse(f"pool case {c['id']}: a wrong change is one of {', '.join(STRATA_WRONG)}")
        if c["kind"] == "correct" and c["stratum"] != "correct":
            refuse(f"pool case {c['id']}: a correct change has stratum correct")
        if c["kind"] not in ("wrong", "correct"):
            refuse(f"pool case {c['id']}: kind is wrong or correct")
        if c["stratum"] == "planted_fault" and c.get("confirmed_by") != "differential run":
            refuse(f"pool case {c['id']}: a planted fault must be confirmed by a differential run")


DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def validate_after_cutoff(cases, cutoff):
    """Ground truth of set v2. A case is a source nobody can have trained the checker on, and a correct one was merged, not reverted and passes
    the repository's full suite. Where two people labelled a case and differ, a third decision is recorded or the case stays out."""
    if not isinstance(cutoff, str) or not DAY_RE.match(cutoff):
        refuse("the pool names no checker_cutoff date (YYYY-MM-DD)")
    for c in cases:
        merged = c.get("merged_at")
        if not isinstance(merged, str) or not DAY_RE.match(merged[:10]):
            refuse(f"pool case {c['id']}: missing merged_at")
        if merged[:10] <= cutoff:
            refuse(f"pool case {c['id']}: merged on {merged[:10]}, not after the checker model's cutoff {cutoff}")
        for k in ("service", "monorepo"):
            if not isinstance(c.get(k), bool):
                refuse(f"pool case {c['id']}: missing {k} (true or false)")
        if c["kind"] == "correct" and c.get("reverted") is not False:
            refuse(f"pool case {c['id']}: a correct change must be checked as not reverted")
        if c["kind"] == "correct" and c.get("full_suite") != "pass":
            refuse(f"pool case {c['id']}: a correct change must pass the repository's full suite")
        said = c.get("labels")
        if said is None:
            continue
        if not isinstance(said, list) or len(said) != 2 or any(x not in ("correct", "wrong") for x in said):
            refuse(f"pool case {c['id']}: labels are two people's words, correct or wrong")
        final = c.get("adjudicated") if said[0] != said[1] else said[0]
        if final not in ("correct", "wrong"):
            refuse(f"pool case {c['id']}: two people differ and no adjudicated label is recorded")
        if final != c["kind"]:
            refuse(f"pool case {c['id']}: people call it {final} and the pool calls it {c['kind']}")


def agreement(cases):
    """How often two people gave the same label, and Cohen's kappa: the agreement beyond what their own shares would give by chance."""
    both = [c["labels"] for c in cases if c.get("labels")]
    n = len(both)
    if n == 0:
        return {"double_labelled": 0, "same": 0, "share": None, "kappa": None}
    same = sum(1 for a, b in both if a == b)
    first = sum(1 for a, _ in both if a == "correct") / n
    second = sum(1 for _, b in both if b == "correct") / n
    chance = first * second + (1 - first) * (1 - second)
    return {"double_labelled": n, "same": same, "share": round(same / n, 4), "kappa": round((same / n - chance) / (1 - chance), 4) if chance < 1 else None}


def after_cutoff_shape(kept, rules):
    """What set v2 must look like, measured on the cases kept. Each miss is a refusal that names the number."""
    n = len(kept)
    repos = {c["repo"] for c in kept}
    langs = {c["language"] for c in kept}
    service = sum(1 for c in kept if c["service"])
    mono = {c["repo"] for c in kept if c["monorepo"]}
    agreed = agreement(kept)
    if len(repos) < rules["min_repos"]:
        refuse(f"set v2 needs {rules['min_repos']} repositories, the pool gives {len(repos)}")
    if len(langs) < rules["min_languages"]:
        refuse(f"set v2 needs {rules['min_languages']} languages, the pool gives {len(langs)}")
    if service / n < rules["min_service_share"]:
        refuse(f"set v2 needs a third of its cases with a service or database, the pool gives {service} of {n}")
    if len(mono) < rules["min_monorepos"]:
        refuse("set v2 needs at least one monorepo")
    if agreed["double_labelled"] / n < rules["min_double_labelled"]:
        refuse(f"set v2 needs two people's labels on 20% of its cases, the pool has them on {agreed['double_labelled']} of {n}")
    return {"repositories": len(repos), "languages": sorted(langs), "service_cases": service, "monorepos": len(mono), "agreement": agreed}


def cap_by_repo(cases, seed, share=MAX_REPO_SHARE, why="fewer than 7 repositories"):
    """At most `share` of the set from one repository. The set size N is the largest one for which every repository trimmed to
    floor(share * N) still holds N cases (so no repository passes the cap of the final set); within a repository the cases kept
    are the first in hash order. Fewer than 7 repositories can never meet 15% (20 for 5%), and that is a refusal."""
    ordered = sorted(cases, key=lambda c: order_key(seed, c["id"]))
    per = {}
    for c in ordered:
        per.setdefault(c["repo"], []).append(c)
    for n in range(len(ordered), 0, -1):
        cap = int(share * n + 1e-9)
        if cap >= 1 and sum(min(len(v), cap) for v in per.values()) >= n:
            return [c for v in per.values() for c in v[:cap]]
    refuse(f"the pool cannot meet the {round(share * 100)}% repository cap ({why})")


def halves(cases, seed):
    """Development and held-out halves, split inside each (kind, stratum) group so no stratum is pooled; the odd case goes to development."""
    dev, held = [], []
    groups = {}
    for c in cases:
        groups.setdefault((c["kind"], c["stratum"]), []).append(c)
    for _, g in sorted(groups.items()):
        g = sorted(g, key=lambda c: order_key(seed + "/split", c["id"]))
        n = (len(g) + 1) // 2
        dev += g[:n]
        held += g[n:]
    return dev, held


def counts(cases):
    out = {}
    for c in cases:
        key = c["stratum"]
        out[key] = out.get(key, 0) + 1
    return dict(sorted(out.items()))


def cmd_split(a):
    pool_file = Path(a.pool)
    try:
        pool = json.loads(pool_file.read_text())
        cases = pool["cases"]
    except (OSError, ValueError, KeyError):
        refuse("the pool file is not a JSON object with a cases list")
    rules = SET_RULES[a.rules]
    validate_pool(cases)
    if a.rules == "after-cutoff":
        validate_after_cutoff(cases, pool.get("checker_cutoff"))
    kept = cap_by_repo(cases, a.seed, rules["max_repo_share"], rules["why_cap"])
    # Test B's issues are correct changes with an issue text; they leave the set before the halves are cut, so no gate shares a source with another.
    issues = sorted((c for c in kept if c["kind"] == "correct" and c.get("issue")), key=lambda c: order_key(a.seed + "/issues", c["id"]))[:a.issues]
    if len(issues) < a.issues:
        refuse(f"--issues {a.issues}: the pool has {len(issues)} correct cases that name their issue")
    taken = {c["id"] for c in issues}
    if taken:
        kept = cap_by_repo([c for c in kept if c["id"] not in taken], a.seed, rules["max_repo_share"], rules["why_cap"])
    shape = after_cutoff_shape(kept, rules) if a.rules == "after-cutoff" else {}
    dev, held = halves(kept, a.seed)
    out = Path(a.out)
    for name, half in (("dev", dev), ("heldout", held), *((("issues", issues),) if issues else ())):
        d = out / name
        d.mkdir(parents=True, exist_ok=True)
        for c in half:
            src = pool_file.parent / c["patch"]
            if not src.is_file():
                refuse(f"pool case {c['id']}: no patch file {c['patch']}")
            (d / "patches").mkdir(exist_ok=True)
            shutil.copyfile(src, d / "patches" / f"{c['id']}.patch")
        (d / "cases.json").write_text(json.dumps([dict(c, patch=f"patches/{c['id']}.patch") for c in sorted(half, key=lambda c: c["id"])], indent=2) + "\n")
    pw = sum(1 for c in kept if c["stratum"] == "plausible_wrong")
    repos = {}
    for c in kept:
        repos[c["repo"]] = repos.get(c["repo"], 0) + 1
    built = {"seed": a.seed, "pool": len(cases), "kept_after_repo_cap": len(kept), "dropped_by_repo_cap": len(cases) - len(kept),
             "max_repo_share": round(max(repos.values()) / len(kept), 4) if kept else 0.0,
             "development": counts(dev), "heldout": counts(held),
             "plausible_wrong_target": rules["target"], "plausible_wrong_built": pw,
             "shortfall": max(0, rules["target"] - pw)}
    if a.rules == "after-cutoff":
        right = sum(1 for c in kept if c["kind"] == "correct")
        built.update(shape, rules=a.rules, checker_cutoff=pool["checker_cutoff"], checker_model=pool.get("checker_model"), test_b_issues=len(issues),
                     correct_target=rules["target_correct"], correct_built=right, correct_shortfall=max(0, rules["target_correct"] - right))
    if built["shortfall"]:
        built["resize"] = (f"plausible-wrong sources reached {pw} of {rules['target']}: the gate is resized to the held-out "
                           f"count actually built ({built['heldout'].get('plausible_wrong', 0)}) before the run")
    (out / "built.json").write_text(json.dumps(built, indent=2, sort_keys=True) + "\n")
    print(json.dumps(built, sort_keys=True))
    return 0


def cmd_seal(a):
    key = read_key(a.key_file)
    man = load_manifest()
    if a.set in man["sets"]:
        refuse(f"set {a.set} is already sealed; a sealed set is never re-sealed")
    if any(r[0] == a.set for r in spent_rows()):
        refuse(f"set {a.set} is already spent")
    held = Path(a.heldout_dir)
    if not held.is_dir() or not any(held.rglob("*")):
        refuse("the held-out directory is empty or missing")
    tar = det_tar(held)
    cipher = openssl("-e", tar, key)
    HELD.mkdir(exist_ok=True)
    (HELD / f"{a.set}.enc").write_bytes(cipher)
    entry = {"heldout": {"file": f"heldout/{a.set}.enc", "plain_sha256": sha256(tar), "cipher_sha256": sha256(cipher),
                         "files": sum(1 for p in held.rglob("*") if p.is_file()), "sealed_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}}
    if a.built:
        try:
            entry["built"] = json.loads(Path(a.built).read_text())
        except (OSError, ValueError):
            refuse("the built file is not JSON")
    if a.dev_dir:
        entry["development"] = {"path": a.dev_dir, "files": dev_listing(ROOT / a.dev_dir)}
    man["sets"][a.set] = entry
    MANIFEST.write_text(json.dumps(man, indent=2, sort_keys=True) + "\n")
    print(f"custody: sealed {a.set}: {entry['heldout']['files']} files, plain {entry['heldout']['plain_sha256'][:12]}, cipher {entry['heldout']['cipher_sha256'][:12]}")
    print("custody: commit MANIFEST.json and heldout/ before the first run, then delete the plain half")
    return 0


def results():
    try:
        rows = json.loads(RESULTS.read_text()).get("results", [])
    except (OSError, ValueError):
        return []
    return [r for r in rows if isinstance(r, dict)]


def count(v):
    return type(v) is int and v >= 0


def valid_bar(bar):
    if (not isinstance(bar, dict) or not {"min", "max"}.intersection(bar) or set(bar) - {"min", "max", "of"}
            or not all(map(count, bar.values())) or bar.get("of") == 0):
        return False
    return (bar.get("min", 0) <= bar.get("max", float("inf"))
            and max(bar.get("min", 0), bar.get("max", 0)) <= bar.get("of", float("inf")))


def measured(name, bar, counts):
    n, total = counts.get(name), counts.get(name + "_of")
    return (valid_bar(bar) and count(n) and within(bar, n)
            and (("of" not in bar and name + "_of" not in counts)
                 or (count(total) and total == bar.get("of", total) and n <= total)))


def consistent(counts):
    # foreign.py scores these as disjoint outcomes on the same correct cases.
    if not {"correct_verified", "wrong_holds"}.issubset(counts):
        return True
    hit, held = counts["correct_verified"], counts["wrong_holds"]
    size, other = counts.get("correct_verified_of"), counts.get("wrong_holds_of")
    return all(map(count, (hit, held, size, other))) and size == other and hit + held <= size


def final_bars(gate):
    bars = gate.get("bars")
    if (not isinstance(bars, dict) or not bars or not all(map(valid_bar, bars.values()))
            or gate.get("owed", []) != []):
        return False
    if gate.get("gate") == "C2":
        # PROOF-PASSPORT.md requires both populations before version 2 can become the default.
        wrong, correct = bars.get("false_verified", {}), bars.get("correct_verified", {})
        return ("max" in wrong and "of" in wrong and correct.get("min", 0) > 0 and "of" in correct)
    return True


def meets_gate(gate, counts, returncode):
    return (count(returncode) and returncode == 0 and isinstance(counts, dict)
            and final_bars(gate) and consistent(counts)
            and all(measured(k, b, counts) for k, b in gate["bars"].items()))


def run_scorer(cmd, env, cwd=None):
    # A candidate scorer reports only through the private, validated counts file.
    streams = dict(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) if cwd else {}
    try:
        return subprocess.run(cmd, env=env, cwd=cwd, **streams).returncode
    except OSError:
        return 127


def distinct(pairs):
    values = dict(pairs)
    if len(values) != len(pairs):
        raise ValueError("repeated field")
    return values


def load_counts(path):
    try:
        data = json.loads(Path(path).read_text(), object_pairs_hook=distinct)
        return {k: v for k, v in data.items() if count(v)} if isinstance(data, dict) else {}
    except (OSError, ValueError, RecursionError):
        return {}


def final_gates(sid):
    gates = gate_for(sid)
    if not gates:
        refuse(f"no gate in PREDICTIONS.json names set {sid}; the bars are written before the run")
    for gate in gates:
        if not gate.get("gate") or gate.get("half") != "heldout" or not final_bars(gate):
            refuse(f"gate {gate.get('gate')} has missing, invalid or owed bars; finalize them before the run")
    return gates


def record_result(sid, decision, tag, day, counts, *, returncode, gates=None):
    """One row for each gate the set was run for. `passed` needs every bar reported and held, over as many cases as the bar names (<bar>_of), and
    nothing owed: a bar set after the run is no bar, and 0 wrong of 40 measured is not 0 of 300."""
    rows = results()
    gates = gates if gates is not None else gate_for(sid)
    met = bool(gates)
    for g in gates:
        bars = g.get("bars") or {}
        passed = meets_gate(g, counts, returncode)
        met = met and passed
        rows.append({"gate": g["gate"], "label_version": g.get("label_version"), "set": sid, "decision": decision, "tag": tag, "date": day,
                     "counts": counts, "bars": bars, "owed": g.get("owed", []), "returncode": returncode, "passed": passed})
    RESULTS.write_text(json.dumps({"results": rows}, indent=2, sort_keys=True) + "\n")
    return returncode or int(not met)


def confirmed(row, version):
    """A saved flag alone is not evidence. Recheck the row against the finalized gate for that version."""
    gates = [g for g in prediction_gates() if g.get("gate") == row.get("gate") and g.get("set") == row.get("set")]
    if len(gates) != 1 or version == 2 and row.get("gate") != "C2":
        return False
    gate = gates[0]
    return (gate.get("half") == "heldout" and count(gate.get("label_version")) and gate["label_version"] == version
            and count(row.get("label_version")) and row["label_version"] == version and row.get("passed") is True
            and isinstance(row.get("tag"), str) and TAG_RE.fullmatch(row["tag"]) is not None
            and final_bars(row) and row.get("owed") == [] and row.get("bars") == gate.get("bars")
            and meets_gate(gate, row.get("counts"), row.get("returncode")))


def label_gate_problems():
    """GitHub issue 939: the default label definition version and the page's sentence about gate C2 follow the recorded results, never the other way."""
    if not LABEL_TYPES.exists() and not LABEL_PAGE.exists():
        return []  # a copy of this directory without the engine (the tests' throwaway repository)
    try:
        default = int(re.search(r"^export const LABEL_DEFINITION_VERSION = (\d+);", LABEL_TYPES.read_text(), re.M).group(1))
        page = LABEL_PAGE.read_text()
    except (OSError, AttributeError):
        return ["cannot read the default label version and the gate C2 statement"]
    bad = []
    rows = results()
    runs = [r for r in rows if r.get("label_version") == default or default == 2 and r.get("gate") == "C2"]
    if default > 1 and not (runs and confirmed(runs[-1], default)):  # a later miss takes an earlier pass back
        bad.append(f"label definition version {default} is the default but no passed result of its gate is recorded in RESULTS.json")
    c2 = [r for r in rows if r.get("gate") == "C2"]
    want = "Gate C2: not run."
    if c2:
        tag = c2[-1].get("tag")
        verified = confirmed(c2[-1], 2)
        if c2[-1].get("passed") is True and not verified:
            bad.append("gate C2 claims a pass without complete matching measurements")
        want = f"Gate C2: passed ({tag})." if verified else f"Gate C2: failed ({tag}); version 1 stays."
    if want not in page:
        bad.append(f"docs/PROOF-PASSPORT.md does not say \"{want}\"")
    return bad


def cmd_check(a):
    man = load_manifest()
    bad = label_gate_problems()
    for sid, e in sorted(man["sets"].items()):
        f = HERE / e["heldout"]["file"]
        if not f.is_file():
            bad.append(f"{sid}: {e['heldout']['file']} is missing")
        elif sha256(f.read_bytes()) != e["heldout"]["cipher_sha256"]:
            bad.append(f"{sid}: the stored ciphertext does not match the committed hash")
    for g in prediction_gates():
        for name, bar in sorted((g.get("bars") or {}).items()):
            if not valid_bar(bar):
                bad.append(f"gate {g.get('gate')}: bar {name} is not written as counts")
        e = man["sets"].get(g.get("set"))
        built = (e or {}).get("built")
        if built:
            limit = {"false_verified": built["heldout"].get("plausible_wrong"), "correct_verified": built["heldout"].get("correct")}
            for name, cap in limit.items():
                of = ((g.get("bars") or {}).get(name) or {}).get("of")
                if of is not None and cap is not None and of > cap:
                    bad.append(f"gate {g['gate']}: bar {name} is of {of} but the held-out half holds {cap}; resize the gate before the run")
    for p in git("ls-files", "benchmarks/sets").stdout.split():
        if KEY_NAME_RE.search(Path(p).name):
            bad.append(f"{p}: a key-like file is tracked in the sets directory")
    for line in bad:
        print(f"custody: check failed: {line}", file=sys.stderr)
    if not bad:
        print(f"custody: check ok: {len(man['sets'])} set(s)")
    return 1 if bad else 0


def spent_rows():
    if not SPENT.is_file():
        return []
    return [l.split("\t") for l in SPENT.read_text().splitlines()[1:] if l.strip()]


def prediction_gates():
    try:
        return json.loads(PREDICTIONS.read_text()).get("gates", [])
    except (OSError, ValueError):
        return []


def gate_for(sid):
    return [g for g in prediction_gates() if g.get("set") == sid]


def within(bar, observed):
    lo, hi = bar.get("min"), bar.get("max")
    return (lo is None or observed >= lo) and (hi is None or observed <= hi)


def fmt_bar(name, bar, counts):
    observed = counts.get(name)
    lo, hi, of = bar.get("min"), bar.get("max"), bar.get("of")
    want = (f">= {lo}" if lo is not None else "") + (f"<= {hi}" if hi is not None else "") + (f" of {of}" if of is not None else "")
    if observed is None:
        return f"  {name}: bar {want.strip()}, result not reported"
    return f"  {name}: bar {want.strip()}, result {observed} -> {'within the bar' if measured(name, bar, counts) else 'OUTSIDE the bar'}"


def cmd_report(a):
    gates = gate_for(a.set)
    if not gates:
        refuse(f"no gate in PREDICTIONS.json names set {a.set}")
    counts = load_counts(a.counts)
    for g in gates:
        print(f"gate {g['gate']} on set {a.set} (bars written before the run):")
        for name, bar in sorted(g["bars"].items()):
            print(fmt_bar(name, bar, counts))
        if not consistent(counts):
            print("  inconsistent counts for the same correct cases, gate failed")
        for owed in g.get("owed", []):
            print(f"  owed before the run: {owed}")
    return 0


def private_file(path, limit, owner=False):
    """Never follow a link to a review, result or scoring input."""
    if path.resolve() != path or not path.is_file():
        raise ValueError
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        st = os.fstat(f.fileno())
        if (not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_size > limit or
                owner and (st.st_uid != os.getuid() or st.st_mode & 0o077)):
            raise ValueError
        data = f.read(limit + 1)
        if len(data) != st.st_size:
            raise ValueError
        return data


def records(which, create):
    """One owner's durable state, shared by all their checkouts. Never use TMPDIR or a caller-selected output."""
    path = Path.home()
    for part in ("", ".loki-dev", "truth", which):
        path /= part
        if part and create:
            path.mkdir(mode=0o700, exist_ok=True)
        st = path.lstat()
        if (not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & (0o077 if part == which else 0o022)
                or path.resolve() != path or inside_repo(path)):
            refuse("custody requires private owner directories outside the repository")
    return path


def create_record(path, data):
    """Exclusive, durable creation. A crash leaving a short record blocks later use."""
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "wb") as f:
        raw = (json.dumps(data, sort_keys=True, allow_nan=False) + "\n").encode()
        f.write(raw)
        f.flush()
        os.fsync(f.fileno())
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    return sha256(raw)


def reservation(a, plain, approval, *, write):
    """Both names matter. A new decision, branch, alias or re-encryption cannot reuse this half."""
    if not isinstance(plain, str) or not re.fullmatch("[0-9a-f]{64}", plain):
        refuse("invalid held-out identity")
    state = records("custody", True)
    identity = {"set": a.set, "decision": a.decision, "plain_sha256": plain}
    claim = dict(identity, route="candidate", approval=approval) if approval else dict(identity, route="tag")
    paths = [state / ("spent-" + key + ".json") for key in (sha256(a.set.encode()), plain)]
    if os.path.lexists(state / ("complete-" + sha256(a.set.encode()) + ".json")):
        refuse("this set already has a candidate measurement")
    existing = [path for path in paths if os.path.lexists(path)]
    if existing:
        # Preserve only the existing tag route's retry of its own decision.
        if (approval or len(existing) != len(paths) or
                any(json.loads(private_file(p, 16384, True), object_pairs_hook=distinct) != claim for p in paths)):
            refuse("this set or sealed content already has a reservation")
    elif write:
        for path in paths:
            create_record(path, claim)
    return paths, claim


def committed(path, head):
    name = path.relative_to(ROOT).as_posix()
    data = private_file(path, 4 * 1024 * 1024)
    blob = subprocess.run(["git", "-C", str(ROOT), "show", head + ":" + name], capture_output=True)
    if blob.returncode or data != blob.stdout:
        refuse("a required file does not match the reviewed commit")
    return data


class Review(NamedTuple):
    reader: dict
    approval: dict
    scorer: bytes
    held: dict
    gates: list


def reviewed(a):
    """Explicit review of this exact source, artifact and scorer. No default approval or scorer."""
    if (not all(re.fullmatch("[A-Za-z0-9][A-Za-z0-9._-]{0,99}", s) for s in (a.set, a.decision)) or
            not re.fullmatch("[a-f0-9]{40}(?:[a-f0-9]{24})?", a.commit) or
            not re.fullmatch("[a-f0-9]{64}", a.package_sha256) or
            not re.fullmatch(r"benchmarks/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.py", a.scorer)):
        refuse("a full commit, package digest, set, decision and tracked Python scorer are required")
    try:
        approval = private_file(records("custody", False) / ("approve-" + a.set + ".json"), 16384, True)
    except (OSError, ValueError):
        refuse("missing or unsafe private candidate approval")
    for args, expected in ((["rev-parse", "--show-toplevel"], str(ROOT)), (["rev-parse", "HEAD"], a.commit),
                           (["status", "--porcelain", "--untracked-files=all"], "")):
        r = git(*args)
        if r.returncode or r.stdout.strip() != expected:
            refuse("the reviewed candidate must be the exact clean working tree")
    tags = git("tag", "--points-at", "HEAD")
    if tags.returncode or any(TAG_RE.fullmatch(tag) for tag in tags.stdout.splitlines()):
        refuse("candidate custody is only for an untagged release")
    committed(Path(__file__).resolve(), a.commit)
    when = git("show", "-s", "--format=%ct", a.commit)
    if when.returncode or not 0 < int(when.stdout) <= dt.datetime.now(dt.timezone.utc).timestamp():
        refuse("the release commit cannot be dated in the future")
    scorer = committed(ROOT / a.scorer, a.commit)
    expected = dict(schema="loki.candidate-custody/1", approved=True, set=a.set, decision=a.decision, commit=a.commit,
                    package_sha256=a.package_sha256, scorer=a.scorer, scorer_sha256=sha256(scorer))
    got = json.loads(approval, object_pairs_hook=distinct)
    if got != expected or got["approved"] is not True:
        refuse("candidate approval does not cover these exact inputs")
    reader = ROOT / "scripts" / "release_evidence.py"
    committed(reader, a.commit)
    ev = runpy.run_path(str(reader))
    doc = ev["document"]
    package = Path(a.candidate_package)
    if inside_repo(package) or package.resolve() != package or package.stat().st_nlink != 1:
        refuse("a regular reviewed archive outside the repository is required")
    version = committed(ROOT / "VERSION", a.commit).decode().strip()
    if not TAG_RE.fullmatch("v" + version):
        refuse("the candidate needs a stable release version")
    manifest = doc(committed(ROOT / "package.json", a.commit))
    digest, error = ev["package_identity"](package, version, manifest, ROOT, a.commit)
    if error or digest != a.package_sha256:
        refuse("candidate archive does not match the reviewed release")
    gates = doc(committed(PREDICTIONS, a.commit))["gates"]
    if (not all(ev["bars_ok"](g) and not g.get("owed") for g in gates) or
            len({g["gate"] for g in gates}) != len(gates)):
        refuse("predictions must be complete before a candidate run")
    for g in gates:
        if g.get("half") != "heldout":
            continue
        bars = g["bars"]
        if (not final_bars(g) or not ev["positive_bar"]([g]) or "max" not in bars.get("false_verified", {}) or
                any("of" not in b for b in bars.values()) or "wrong_holds" in bars and
                bars["wrong_holds"]["of"] != bars.get("correct_verified", {}).get("of")):
            refuse("every held-out gate needs final error and positive yield bars with denominators")
    selected = [g for g in gates if g["set"] == a.set]
    if len(selected) != 1 or selected != final_gates(a.set):
        refuse("one unambiguous held-out gate is required")
    sets = doc(committed(MANIFEST, a.commit))["sets"]
    entry = sets[a.set]
    held = entry["heldout"]
    if "built" in entry:
        built = entry["built"]["heldout"]
        for name, field in (("false_verified", "plausible_wrong"), ("correct_verified", "correct")):
            if name in selected[0]["bars"] and (not count(built.get(field)) or built[field] != selected[0]["bars"][name]["of"]):
                refuse("a bar does not match the committed population")
    if held["file"] != f"heldout/{a.set}.enc":
        refuse("the requested sealed file must belong to this set")
    spent = committed(SPENT, a.commit).decode().splitlines()
    if not spent or spent[0] != "set\tdecision\tdate\ttag\tmanifest_sha256" or any(len(r.split("\t")) != 5 for r in spent[1:]):
        refuse("invalid prior decision ledger")
    prior = {r.split("\t")[0] for r in spent[1:]}
    prior.update(r["set"] for r in doc(committed(RESULTS, a.commit))["results"])
    for path in records("scores", True).glob("*.json"):
        score = doc(private_file(path, 1024 * 1024, True))
        if score.get("half") not in ("dev", "development"):
            prior.add(score["set"])
    if any(s == a.set or s in sets and sets[s]["heldout"]["plain_sha256"] == held["plain_sha256"] for s in prior):
        refuse("an earlier decision already used this set or its content")
    return Review(ev, expected, scorer, held, selected)


def score_link(repo, file, row, version, gates, package=None):
    """Read-only release check. An untagged score needs the owner's original completion.
    Historical counts can corroborate only the actual tagged build and decision they name."""
    def git(*args):
        return subprocess.check_output(["git", "--no-replace-objects", "-C", repo, *args], stderr=subprocess.DEVNULL)

    def obj(data):
        return json.loads(data, object_pairs_hook=distinct)

    try:
        head, sid, decision = row["engine"]["sha"], row["set"], row["decision"]
        if (not re.fullmatch("[a-f0-9]{40}(?:[a-f0-9]{24})?", head) or
                not all(re.fullmatch("[A-Za-z0-9][A-Za-z0-9._-]{0,99}", s) for s in (sid, decision))):
            return False
        manifest = git("show", head + ":benchmarks/sets/MANIFEST.json")
        plain = obj(manifest)["sets"][sid]["heldout"]["plain_sha256"]
        if not re.fullmatch("[a-f0-9]{64}", plain):
            return False
        key = sha256(sid.encode())
        if row.get("source") == "candidate-custody/1":
            state = records("custody", False)
            score = records("scores", False) / f"candidate-{head}-{sid}.json"
            if "tag" in row or Path(file) != score or not count(row.get("returncode")) or row["returncode"] != 0:
                return False
            data = private_file(score, 1024 * 1024, True)
            if obj(data) != row:
                return False
            scorer = row["approval"]["scorer"]
            if not re.fullmatch(r"benchmarks/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.py", scorer):
                return False
            approval = dict(schema="loki.candidate-custody/1", approved=True, set=sid, decision=decision, commit=head,
                            package_sha256=row["engine"]["package_sha256"], scorer=scorer,
                            scorer_sha256=sha256(git("show", head + ":" + scorer)))
            claim = dict(set=sid, decision=decision, plain_sha256=plain, route="candidate", approval=approval)
            expected = {f"approve-{sid}.json": approval, f"spent-{key}.json": claim, f"spent-{plain}.json": claim,
                        f"complete-{key}.json": dict(claim=claim, score_sha256=sha256(data))}
            exact = lambda v: json.dumps(v, allow_nan=False, sort_keys=True)
            return (exact(approval) == exact(row["approval"]) and
                    all(exact(obj(private_file(state / name, 16384, True))) == exact(value)
                        for name, value in expected.items()))

        # Tagged custody wrote public records after the release, on the main line.
        # No candidate score or renamed reservation may fall back to a free-standing summary.
        tag = "v" + version
        if ("source" in row or "approval" in row or row.get("tag") != tag or not TAG_RE.fullmatch(tag) or
                not count(row.get("returncode", 0)) or row.get("returncode", 0) or
                git("rev-parse", "--verify", "refs/tags/" + tag + "^{commit}").decode().strip() != head):
            return False
        main = git("rev-parse", "--verify", "refs/heads/main^{commit}").decode().strip()
        git("merge-base", "--is-ancestor", head, main)
        public = main + ":benchmarks/sets/"
        ledger = git("show", public + "SPENT.tsv").decode().splitlines()
        if ledger[0] != "set\tdecision\tdate\ttag\tmanifest_sha256":
            return False
        uses = [r.split("\t") for r in ledger[1:] if r.startswith(sid + "\t")]
        if len(uses) != 1 or uses[0] != [sid, decision, dt.date.fromisoformat(uses[0][2]).isoformat(), tag, sha256(manifest)[:16]]:
            return False
        results = obj(git("show", public + "RESULTS.json"))["results"]
        for gate in gates:
            found = [r for r in results if r["set"] == sid and r["gate"] == gate["gate"] and r["decision"] == decision]
            if len(found) != 1:
                return False
            result = found[0]
            # Historical public counts did not identify the tested archive.
            # A package-bound decision needs that additional fact at the source.
            if (result["tag"] != tag or result["date"] != uses[0][2] or result["passed"] is not True
                    or (package and result.get("package_sha256") != package)
                    or not meets_gate(gate, result["counts"], result["returncode"]) or result.get("owed")
                    or result.get("label_version") != gate.get("label_version") or result["bars"] != gate["bars"]):
                return False
            for field in gate["bars"]:
                for metric, source in ((field, "counts"), (field + "_of", "totals")):
                    n = result["counts"][metric]
                    if not count(n) or n != row[source][field]:
                        return False
        return bool(gates)
    except (OSError, SystemExit, ValueError, TypeError, KeyError, AttributeError, IndexError,
            RecursionError, subprocess.CalledProcessError):
        return False


def candidate_score(a, review, markers, archive, half, counts):
    ev, approval, scorer, _, gates = review
    work = half.parent
    package, script = work / "candidate.tgz", work / "score.py"
    package.write_bytes(archive)
    script.write_bytes(scorer)
    env = dict(HOME=str(work), TMPDIR=str(work), PATH=os.defpath, HELDOUT_DIR=str(half), HELDOUT_COUNTS=str(counts),
               CANDIDATE_PACKAGE=str(package), CANDIDATE_PACKAGE_SHA256=a.package_sha256, CANDIDATE_COMMIT=a.commit)
    frozen = dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")
    rc = run_scorer([sys.executable, "-IB", str(script)], env, cwd=work)
    engine = dict(sha=a.commit, dirty=False, frozen_utc=frozen, package_sha256=a.package_sha256)
    row = dict(source="candidate-custody/1", engine=engine, set=a.set, half="heldout", decision=a.decision,
               approval=approval, returncode=rc, counts={}, totals={}, cost_usd=None, complete=False)
    gate = gates[0]
    if "label_version" in gate:
        row["label_version"] = gate["label_version"]
    try:
        data = ev["document"](private_file(counts, 65536))
        fields = {k for metric in gate["bars"] for k in (metric, metric + "_of")}
        if ev["price"](data.get("cost_usd")):
            row["cost_usd"] = data["cost_usd"]
        label = {"label_version"} if "label_version" in gate else set()
        if (set(data) == fields | label | {"set", "sha", "package_sha256", "complete", "cost_usd"} and
                data["set"] == a.set and
                (not label or count(data["label_version"]) and data["label_version"] == gate["label_version"]) and
                data["sha"] == a.commit and data["package_sha256"] == a.package_sha256 and
                all(count(data[k]) for k in fields)):
            row["counts"] = {k: data[k] for k in gate["bars"]}
            row["totals"] = {k: data[k + "_of"] for k in gate["bars"]}
            row["complete"] = (rc == 0 and data["complete"] is True and row["cost_usd"] is not None and
                               consistent(data) and all(data[k] <= data[k + "_of"] == b["of"] for k, b in gate["bars"].items()))
    except (OSError, ValueError, AttributeError, TypeError, RecursionError):
        pass
    try:
        paths, claim = markers
        if (reviewed(a)._replace(reader=ev) != review or
                any(ev["document"](private_file(p, 16384, True)) != claim for p in paths) or
                sha256(private_file(package, len(archive))) != a.package_sha256 or
                private_file(script, len(scorer)) != scorer):
            raise ValueError
    except (SystemExit, OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError):
        row["complete"], engine["dirty"] = False, True
    reason = ev["assess"](row, gates, a.package_sha256)
    row["committed_bars_passed"] = reason is None
    digest = create_record(records("scores", False) / f"candidate-{a.commit}-{a.set}.json", row)
    create_record(records("custody", False) / ("complete-" + sha256(a.set.encode()) + ".json"),
                  dict(claim=claim, score_sha256=digest))
    print("custody: candidate measurement recorded privately: " + (reason or "within committed bars"))
    if not reason and row["counts"]["false_verified"]:
        print("custody: release readiness still held due to wrong approvals")
    return rc or int(reason is not None)


def cmd_run(a):
    try:
        if a.c == "candidate":
            review = reviewed(a)
            return score_half(a, None, review)
        return tagged_run(a)
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError):
        refuse("unsafe, missing or inconsistent custody inputs or records")


def tagged_run(a):
    if not a.cmd:
        refuse("no command given after --")
    tag = git("describe", "--exact-match", "--tags", "HEAD").stdout.strip()
    if not TAG_RE.match(tag):
        refuse("not started from a release tag (HEAD has no vX.Y.Z tag)")
    if git("status", "--porcelain", "--untracked-files=no").stdout.strip():
        refuse("the working tree has uncommitted changes")
    return score_half(a, tag)


def score_half(a, tag, review=None):
    rel = lambda p: p.relative_to(ROOT).as_posix()
    for f in (MANIFEST, PREDICTIONS, HERE / (load_manifest()["sets"].get(a.set, {}).get("heldout", {}).get("file") or "MANIFEST.json")):
        if git("ls-files", "--error-unmatch", rel(f)).returncode != 0:
            refuse(f"{f.name} is not committed")
    man = load_manifest()
    e = man["sets"].get(a.set)
    if e is None:
        refuse(f"set {a.set} has no entry in MANIFEST.json (its hash is committed before its first run)")
    gates = final_gates(a.set)
    other = [r for r in spent_rows() if r[0] == a.set and r[1] != a.decision]
    if other:
        refuse(f"set {a.set} was spent on {other[0][2]} for decision {other[0][1]}")
    key = read_key(os.environ.get(KEY_ENV))
    cipher_file = HERE / e["heldout"]["file"]
    if review:
        if (e["heldout"] != review.held or gates != review.gates or cipher_file.resolve() != cipher_file or
                not cipher_file.is_file() or cipher_file.stat().st_nlink != 1):
            refuse("unsafe or changed sealed input")
        if (key.resolve() != key or key.stat().st_uid != os.getuid() or key.stat().st_mode & 0o077 or key.stat().st_nlink != 1):
            refuse("candidate custody requires an owner-private key file")
        archive = private_file(Path(a.candidate_package), 128 * 1024 * 1024)
        if sha256(archive) != a.package_sha256:
            refuse("archive changed after review")
    cipher = cipher_file.read_bytes() if cipher_file.is_file() else b""
    if sha256(cipher) != e["heldout"]["cipher_sha256"]:
        refuse("the stored ciphertext does not match the committed hash")
    plain = e["heldout"]["plain_sha256"]
    if review:
        markers = reservation(a, plain, review.approval, write=True)
    else:
        reservation(a, plain, None, write=False)
    tar = openssl("-d", cipher, key)
    if sha256(tar) != e["heldout"]["plain_sha256"]:
        refuse("the decrypted half does not match the committed hash")
    if not review:
        reservation(a, plain, None, write=True)
    work = Path(tempfile.mkdtemp(prefix="loki-heldout.", dir=records("custody", False) if review else None))
    try:
        work.chmod(0o700)
        half = work / "half"
        half.mkdir()
        untar(tar, half)
        counts = work / "counts.json"
        if review:
            return candidate_score(a, review, markers, archive, half, counts)
        env = dict(os.environ, HELDOUT_DIR=str(half), HELDOUT_COUNTS=str(counts))
        env.pop(KEY_ENV, None)
        rc = run_scorer(a.cmd, env)
        today = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d")
        if not SPENT.is_file():
            SPENT.write_text("set\tdecision\tdate\ttag\tmanifest_sha256\n")
        if not any(r[0] == a.set and r[1] == a.decision for r in spent_rows()):
            with open(SPENT, "a") as fh:
                fh.write(f"{a.set}\t{a.decision}\t{today}\t{tag}\t{sha256(MANIFEST.read_bytes())[:16]}\n")
            print(f"custody: {a.set} is now spent for {a.decision}; commit SPENT.tsv and RESULTS.json")
        observed = load_counts(counts)
        status = record_result(a.set, a.decision, tag, today, observed, returncode=rc, gates=gates)
        if rc:
            print(f"custody: scoring command failed with exit {rc}; result recorded as failed", file=sys.stderr)
        else:
            cmd_report(argparse.Namespace(set=a.set, counts=str(counts)))
        return status
    finally:
        shutil.rmtree(work, ignore_errors=True)


def main(argv=None):
    ap = argparse.ArgumentParser(prog="custody.py", description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="c", required=True)
    s = sub.add_parser("seal")
    s.add_argument("--set", required=True)
    s.add_argument("--heldout-dir", required=True)
    s.add_argument("--key-file", required=True)
    s.add_argument("--dev-dir")
    s.add_argument("--built", help="built.json written by split: the counts actually built, kept in the manifest")
    sp = sub.add_parser("split")
    sp.add_argument("--pool", required=True)
    sp.add_argument("--seed", required=True)
    sp.add_argument("--out", required=True)
    sp.add_argument("--rules", choices=sorted(SET_RULES), default="public")
    sp.add_argument("--issues", type=int, default=0, help="after-cutoff: this many issues for test B, kept out of both halves")
    r = sub.add_parser("run")
    r.add_argument("--set", required=True)
    r.add_argument("--decision", required=True)
    r.add_argument("cmd", nargs=argparse.REMAINDER)
    c = sub.add_parser("candidate", allow_abbrev=False, help="one-use measurement of a reviewed release before publication",
                       description="Requires explicit prior custodian approval. See docs/dev/release-checklist.md.")
    c.add_argument("--set", required=True)
    c.add_argument("--decision", required=True)
    c.add_argument("--commit", required=True, help="exact full clean commit ID")
    c.add_argument("--candidate-package", required=True, help="absolute reviewed archive path outside the checkout")
    c.add_argument("--package-sha256", required=True)
    c.add_argument("--scorer", required=True, help="committed Python file under benchmarks, named in the private approval")
    sub.add_parser("check")
    p = sub.add_parser("report")
    p.add_argument("--set", required=True)
    p.add_argument("--counts", required=True)
    a = ap.parse_args(argv)
    if a.c == "run" and a.cmd and a.cmd[0] == "--":
        a.cmd = a.cmd[1:]
    return {"seal": cmd_seal, "run": cmd_run, "candidate": cmd_run, "check": cmd_check, "report": cmd_report, "split": cmd_split}[a.c](a)


if __name__ == "__main__":
    sys.exit(main())
