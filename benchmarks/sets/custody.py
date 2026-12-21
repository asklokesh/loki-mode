#!/usr/bin/env python3
"""Custody of held-out sets (GitHub issue 768): seal, run, check and report.

New file because no existing module owns a held-out set: benchmarks/h2h/ runs arms, release.sh gates a release, and neither stores a
half that the builders must never read. One tool, four commands, files beside it:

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
  custody.py run    --set ID --decision NAME -- CMD...      the only way to decrypt: from a release tag, a clean tree, a committed manifest
                                                            and prediction file, an unspent set; CMD gets $HELDOUT_DIR and writes counts
                                                            to $HELDOUT_COUNTS ("false_verified": 0, "false_verified_of": 300); the report
                                                            prints each bar beside the result
  custody.py check                                          offline: hashes of the stored ciphertext match the manifest, no key in the tree
  custody.py report --set ID --counts FILE                  the bars beside a counts file (what `run` prints)

A refusal is one line on stderr starting "custody: refused:" and exit 3. The key file path comes from --key-file (seal) or the environment
variable LOKI_HELDOUT_KEY_FILE (run); a key inside the repository is refused in both. Nothing here ever writes a key or a plain half into
the repository.
"""

import argparse
import datetime as dt
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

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


def record_result(sid, decision, tag, day, counts):
    """One row for each gate the set was run for. `passed` needs every bar reported and held, over as many cases as the bar names (<bar>_of), and
    nothing owed: a bar set after the run is no bar, and 0 wrong of 40 measured is not 0 of 300."""
    rows = results()
    for g in gate_for(sid):
        bars = g.get("bars") or {}
        passed = bool(bars) and not g.get("owed") and all(isinstance(counts.get(k), int) and within(b, counts[k]) and ("of" not in b or counts.get(f"{k}_of") == b["of"]) for k, b in bars.items())
        rows.append({"gate": g["gate"], "label_version": g.get("label_version"), "set": sid, "decision": decision, "tag": tag, "date": day,
                     "counts": counts, "bars": bars, "owed": g.get("owed", []), "passed": passed})
    RESULTS.write_text(json.dumps({"results": rows}, indent=2, sort_keys=True) + "\n")


def label_gate_problems():
    """GitHub issue 939: the default label definition version and the page's sentence about gate C2 follow the recorded results, never the other way."""
    try:
        default = int(re.search(r"^export const LABEL_DEFINITION_VERSION = (\d+);", LABEL_TYPES.read_text(), re.M).group(1))
        page = LABEL_PAGE.read_text()
    except (OSError, AttributeError):
        return []  # a copy of this directory without the engine (the tests' throwaway repository)
    bad = []
    runs = [r for r in results() if r.get("label_version") == default]
    if default > 1 and not (runs and runs[-1].get("passed") is True):  # the last run decides: a later miss takes an earlier pass back
        bad.append(f"label definition version {default} is the default but no passed result of its gate is recorded in RESULTS.json")
    c2 = [r for r in results() if r.get("gate") == "C2"]
    want = "Gate C2: not run." if not c2 else f"Gate C2: passed ({c2[-1]['tag']})." if c2[-1].get("passed") else f"Gate C2: failed ({c2[-1]['tag']}); version 1 stays."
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
            if not bar or not all(isinstance(v, int) and not isinstance(v, bool) and v >= 0 for v in bar.values()):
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


def fmt_bar(name, bar, observed):
    lo, hi, of = bar.get("min"), bar.get("max"), bar.get("of")
    want = (f">= {lo}" if lo is not None else "") + (f"<= {hi}" if hi is not None else "") + (f" of {of}" if of is not None else "")
    if observed is None:
        return f"  {name}: bar {want.strip()}, result not reported"
    return f"  {name}: bar {want.strip()}, result {observed} -> {'within the bar' if within(bar, observed) else 'OUTSIDE the bar'}"


def cmd_report(a):
    gates = gate_for(a.set)
    if not gates:
        refuse(f"no gate in PREDICTIONS.json names set {a.set}")
    try:
        counts = json.loads(Path(a.counts).read_text())
    except (OSError, ValueError):
        counts = {}
    for g in gates:
        print(f"gate {g['gate']} on set {a.set} (bars written before the run):")
        for name, bar in sorted(g["bars"].items()):
            print(fmt_bar(name, bar, counts.get(name)))
        for owed in g.get("owed", []):
            print(f"  owed before the run: {owed}")
    return 0


def cmd_run(a):
    if not a.cmd:
        refuse("no command given after --")
    tag = git("describe", "--exact-match", "--tags", "HEAD").stdout.strip()
    if not TAG_RE.match(tag):
        refuse("not started from a release tag (HEAD has no vX.Y.Z tag)")
    if git("status", "--porcelain", "--untracked-files=no").stdout.strip():
        refuse("the working tree has uncommitted changes")
    rel = lambda p: p.relative_to(ROOT).as_posix()
    for f in (MANIFEST, PREDICTIONS, HERE / (load_manifest()["sets"].get(a.set, {}).get("heldout", {}).get("file") or "MANIFEST.json")):
        if git("ls-files", "--error-unmatch", rel(f)).returncode != 0:
            refuse(f"{f.name} is not committed")
    man = load_manifest()
    e = man["sets"].get(a.set)
    if e is None:
        refuse(f"set {a.set} has no entry in MANIFEST.json (its hash is committed before its first run)")
    if not gate_for(a.set):
        refuse(f"no gate in PREDICTIONS.json names set {a.set}; the bars are written before the run")
    other = [r for r in spent_rows() if r[0] == a.set and r[1] != a.decision]
    if other:
        refuse(f"set {a.set} was spent on {other[0][2]} for decision {other[0][1]}")
    key = read_key(os.environ.get(KEY_ENV))
    cipher_file = HERE / e["heldout"]["file"]
    cipher = cipher_file.read_bytes() if cipher_file.is_file() else b""
    if sha256(cipher) != e["heldout"]["cipher_sha256"]:
        refuse("the stored ciphertext does not match the committed hash")
    tar = openssl("-d", cipher, key)
    if sha256(tar) != e["heldout"]["plain_sha256"]:
        refuse("the decrypted half does not match the committed hash")
    work = Path(tempfile.mkdtemp(prefix="loki-heldout."))
    try:
        work.chmod(0o700)
        half = work / "half"
        half.mkdir()
        untar(tar, half)
        counts = work / "counts.json"
        env = dict(os.environ, HELDOUT_DIR=str(half), HELDOUT_COUNTS=str(counts))
        env.pop(KEY_ENV, None)
        rc = subprocess.run(a.cmd, env=env).returncode
        today = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d")
        if not SPENT.is_file():
            SPENT.write_text("set\tdecision\tdate\ttag\tmanifest_sha256\n")
        if not any(r[0] == a.set and r[1] == a.decision for r in spent_rows()):
            with open(SPENT, "a") as fh:
                fh.write(f"{a.set}\t{a.decision}\t{today}\t{tag}\t{sha256(MANIFEST.read_bytes())[:16]}\n")
            print(f"custody: {a.set} is now spent for {a.decision}; commit SPENT.tsv and RESULTS.json")
        try:
            said = json.loads(counts.read_text())
        except (OSError, ValueError):
            said = {}
        record_result(a.set, a.decision, tag, today, {k: v for k, v in said.items() if isinstance(v, int)} if isinstance(said, dict) else {})
        shown = argparse.Namespace(set=a.set, counts=str(counts))
        cmd_report(shown)
        return rc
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
    sub.add_parser("check")
    p = sub.add_parser("report")
    p.add_argument("--set", required=True)
    p.add_argument("--counts", required=True)
    a = ap.parse_args(argv)
    if a.c == "run" and a.cmd and a.cmd[0] == "--":
        a.cmd = a.cmd[1:]
    return {"seal": cmd_seal, "run": cmd_run, "check": cmd_check, "report": cmd_report, "split": cmd_split}[a.c](a)


if __name__ == "__main__":
    sys.exit(main())
