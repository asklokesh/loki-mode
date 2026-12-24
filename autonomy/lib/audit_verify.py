"""
Verifier for the dashboard audit logs older installs wrote.

The writer (log_event, rotation, retention, syslog forwarding) belonged to the
Python dashboard server, which was removed; nothing writes these logs now.
What remains reads and checks the files an older install left under
~/.loki/dashboard/audit/:

    python3 autonomy/lib/audit_verify.py verify <audit_dir>
    python3 autonomy/lib/audit_verify.py tip <audit_dir>
    python3 autonomy/lib/audit_verify.py prefix <audit_dir> <n_entries>

The per-run record of a Loki 10 run is .loki/runs/<run id>/events.jsonl and its
sealed receipt (docs/audit-logging.md).
"""

from __future__ import annotations

import hashlib
import json
import re
import sys
from pathlib import Path
from typing import Optional

AUDIT_DIR = Path.home() / ".loki" / "dashboard" / "audit"
CHECKPOINT_NAME = "audit-checkpoint.json"


def _compute_chain_hash(entry_json: str, prev_hash: str) -> str:
    """Compute a SHA-256 chain hash linking this entry to the previous one.

    Each hash depends on the previous entry's hash, so modifying an entry
    invalidates every hash after it. That detects corruption and truncation.

    It is NOT tamper-proof. This hash is unkeyed and the genesis is a constant
    ("0" * 64), so every input is available to anyone who can write the file:
    an attacker can recompute a fully consistent chain over invented history.
    Reproduced in docs/AUDIT-CHAIN-THREAT-MODEL.md. Closing it requires
    something the writer cannot reproduce (an external witness, or a signature
    over the tip with an off-machine key). Do not describe the output of this
    function as tamper-proof.
    """
    return hashlib.sha256((prev_hash + entry_json).encode("utf-8")).hexdigest()


_GENESIS = "0" * 64
_HEX64 = re.compile(r"^[0-9a-f]{64}$")


def _checkpoint_digest(cp: dict) -> str:
    body = {k: v for k, v in cp.items() if k != "checkpoint_hash"}
    return hashlib.sha256(
        json.dumps(body, sort_keys=True, default=str).encode("utf-8")).hexdigest()


def _load_checkpoint(audit_dir) -> "tuple[dict, bool]":
    """Return (checkpoint, ok). ({}, True) when none exists; ({}, False) when
    the file exists but is unreadable, malformed or fails its own digest."""
    path = Path(audit_dir) / CHECKPOINT_NAME
    if not path.exists():
        return {}, True
    try:
        cp = json.loads(path.read_text())
        if (isinstance(cp, dict)
                and isinstance(cp.get("last_pruned_hash"), str)
                and _HEX64.match(cp["last_pruned_hash"])
                and cp.get("checkpoint_hash") == _checkpoint_digest(cp)):
            return cp, True
    except (OSError, ValueError):
        pass
    return {}, False


def _chain_files(audit_dir) -> "tuple[list, str, bool]":
    """Return (files in chain order, start hash, checkpoint_ok). Files named in
    a checkpoint's "removing" list are leftovers of an interrupted prune."""
    audit_dir = Path(audit_dir)
    cp, ok = _load_checkpoint(audit_dir)
    skip = set(cp.get("removing", []))
    files = sorted((p for p in audit_dir.glob("audit-*.jsonl") if p.name not in skip),
                   key=lambda p: p.stat().st_mtime)
    return files, cp.get("last_pruned_hash", _GENESIS), ok


def verify_log_integrity(log_file: str, start_hash: Optional[str] = None) -> dict:
    """Verify the integrity chain of a JSONL audit log file.

    Reads each line, recomputes the chain hash, and compares to the
    stored _integrity_hash. If any entry has been tampered with, all
    subsequent hashes will also fail to match.

    v7.7.15 fix: now accepts an optional `start_hash`. Audit logs rotate
    daily and `_recover_last_hash()` carries the chain across file
    boundaries at WRITE time. Without `start_hash`, verifying any log
    file beyond the first-ever produces a false-negative (the file's
    first entry was hashed against the PREVIOUS file's last hash, not
    against the genesis "0"*64). Pass the previous file's final hash to
    verify correctly, or use the new `verify_all_logs()` wrapper to
    verify the entire chain across all rotated files.

    Args:
        log_file: Path to the JSONL audit log file to verify.
        start_hash: Optional 64-hex starting hash for the chain. If
            omitted, uses the genesis hash "0"*64 (correct only for the
            very first audit log ever created on this machine).

    Returns:
        A dict with:
          - valid (bool): True if the entire chain is intact.
          - entries_checked (int): Number of entries verified.
          - first_tampered_line (int | None): 1-based line number of the
            first entry where the hash chain broke, or None if valid.
          - last_hash (str): The final hash in this file (caller chains
            this into the next file's verification).
    """
    prev_hash = start_hash if start_hash is not None else ("0" * 64)
    entries_checked = 0

    try:
        with open(log_file, "r") as f:
            for line_num, line in enumerate(f, start=1):
                line = line.strip()
                if not line:
                    continue

                try:
                    entry = json.loads(line)
                except json.JSONDecodeError:
                    return {
                        "valid": False,
                        "entries_checked": entries_checked,
                        "first_tampered_line": line_num,
                        "last_hash": prev_hash,
                    }

                stored_hash = entry.pop("_integrity_hash", None)
                if stored_hash is None:
                    # Entry has no integrity hash -- chain is broken
                    return {
                        "valid": False,
                        "entries_checked": entries_checked,
                        "first_tampered_line": line_num,
                        "last_hash": prev_hash,
                    }

                entry_json = json.dumps(entry, sort_keys=True, default=str)
                expected_hash = _compute_chain_hash(entry_json, prev_hash)

                if stored_hash != expected_hash:
                    return {
                        "valid": False,
                        "entries_checked": entries_checked,
                        "first_tampered_line": line_num,
                        "last_hash": prev_hash,
                    }

                prev_hash = stored_hash
                entries_checked += 1

    except FileNotFoundError:
        return {"valid": True, "entries_checked": 0, "first_tampered_line": None,
                "last_hash": prev_hash}

    # Normal exit (no rows or all rows passed): valid + carry last_hash forward
    return {"valid": True, "entries_checked": entries_checked,
            "first_tampered_line": None, "last_hash": prev_hash}


def _file_has_integrity(log_file: str) -> bool:
    """Return True iff the first non-empty entry in `log_file` has an
    `_integrity_hash` field. Used by `verify_all_logs` to skip
    pre-integrity-era files entirely (integrity hashing was introduced
    after some audit logs already existed)."""
    try:
        with open(log_file, "r") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError:
                    return False
                return "_integrity_hash" in entry
    except OSError:
        return False
    return False


def verify_all_logs_in_dir(audit_dir) -> dict:
    """Verify the entire audit chain across all rotated log files in
    an explicit directory.

    This is the directory-parameterized core of :func:`verify_all_logs`.
    The default :func:`verify_all_logs` delegates here with the module
    ``AUDIT_DIR`` so existing callers are unaffected. The explicit-dir
    form lets the unified cross-chain verifier (see ``src/audit/crosslink.js``)
    validate an arbitrary audit directory without mutating module globals.

    Args:
        audit_dir: Path (str or pathlib.Path) to a directory containing
            ``audit-*.jsonl`` files.

    Returns:
        Same shape as :func:`verify_all_logs`.
    """
    audit_dir = Path(audit_dir)
    if not audit_dir.exists():
        return {"valid": True, "files_checked": 0, "files_skipped": 0,
                "entries_checked": 0, "first_tampered_file": None,
                "first_tampered_line": None, "genesis_file": None,
                "verified": False, "status": "nothing_checked"}
    # v7.7.15 council fix (Opus 2): rotated files have name shape
    # `audit-YYYY-MM-DD.HHMMSS.jsonl` (from `_rotate_logs_if_needed` at
    # line 167). Lexicographic sort puts `audit-2026-05-04.123456.jsonl`
    # BEFORE `audit-2026-05-04.jsonl` (because `.1` < `.j` ASCII), which
    # would break chain ordering and false-negative on any user who hit
    # size-based rotation. Sort by mtime instead -- mirrors what
    # `_cleanup_old_logs` already does at line 178.
    files, prev_hash, cp_ok = _chain_files(audit_dir)
    if not cp_ok:
        return {"valid": False, "files_checked": 0, "files_skipped": 0,
                "entries_checked": 0, "first_tampered_file": str(audit_dir / CHECKPOINT_NAME),
                "first_tampered_line": None, "genesis_file": None,
                "verified": False, "status": "tampered"}
    total_entries = 0
    files_checked = 0
    files_skipped = 0
    genesis_file = None
    for log_file in files:
        if genesis_file is None and not _file_has_integrity(str(log_file)):
            files_skipped += 1
            continue
        if genesis_file is None:
            genesis_file = str(log_file)
        result = verify_log_integrity(str(log_file), start_hash=prev_hash)
        files_checked += 1
        total_entries += result.get("entries_checked", 0)
        if not result.get("valid", False):
            return {
                "valid": False,
                "files_checked": files_checked,
                "files_skipped": files_skipped,
                "entries_checked": total_entries,
                "first_tampered_file": str(log_file),
                "first_tampered_line": result.get("first_tampered_line"),
                "genesis_file": genesis_file,
                "verified": False,
                "status": "tampered",
            }
        prev_hash = result.get("last_hash", prev_hash)
    # `valid` means "no break found" and stays True for an empty chain (the
    # cross-chain verifier reads it). `verified` and `status` say whether
    # anything was actually checked: zero files checked is not a verified chain.
    return {
        "valid": True,
        "files_checked": files_checked,
        "files_skipped": files_skipped,
        "entries_checked": total_entries,
        "first_tampered_file": None,
        "first_tampered_line": None,
        "genesis_file": genesis_file,
        "verified": files_checked > 0,
        "status": "verified" if files_checked > 0 else "nothing_checked",
    }


def verify_all_logs() -> dict:
    """v7.7.15: verify the entire audit chain across all rotated log files.

    Walks `AUDIT_DIR/audit-*.jsonl` in chronological order, threading
    the chain hash from one file to the next via `start_hash`. Skips
    files from the pre-integrity era (files whose first entry has no
    `_integrity_hash` field, because integrity hashing was introduced
    after some audit logs already existed).

    Returns:
        A dict with:
          - valid (bool): True if the entire cross-file chain is intact.
          - files_checked (int): Count of integrity-bearing files inspected.
          - files_skipped (int): Count of pre-integrity files skipped.
          - entries_checked (int): Total entries verified across all files.
          - first_tampered_file (str | None): Path to the first file
            whose chain broke, or None if valid.
          - first_tampered_line (int | None): 1-based line number in
            that file where the chain broke, or None if valid.
          - genesis_file (str | None): Path to the first integrity-bearing
            log file (the chain's genesis on this machine), or None if
            no integrity-bearing files exist.
    """
    return verify_all_logs_in_dir(AUDIT_DIR)


def compute_chain_tip_in_dir(audit_dir) -> dict:
    """Return the current tip (last hash) of the Python audit chain in
    an explicit directory, plus a verification verdict for that chain.

    Used by the unified cross-chain verifier to anchor the Python chain
    state into the JS (``src/audit/log.js``) hash chain via a
    cross-link record, and to reconcile a previously recorded anchor
    against the live chain.

    Args:
        audit_dir: Path (str or pathlib.Path) to the Python audit dir.

    Returns:
        A dict with:
          - genesis (str): The genesis hash for this chain ("0"*64).
          - tip_hash (str): The last integrity hash, or the genesis hash
            if the chain is empty.
          - entries (int): Total integrity-bearing entries in the chain.
          - valid (bool): Whether the chain verifies end-to-end.
          - chain_id (str): Stable identifier for this chain family.
    """
    result = verify_all_logs_in_dir(audit_dir)
    audit_dir = Path(audit_dir)
    genesis = "0" * 64
    tip_hash = genesis
    if audit_dir.exists():
        files, prev, _cp_ok = _chain_files(audit_dir)
        for log_file in files:
            if not _file_has_integrity(str(log_file)):
                continue
            r = verify_log_integrity(str(log_file), start_hash=prev)
            prev = r.get("last_hash", prev)
        tip_hash = prev
    return {
        "genesis": genesis,
        "tip_hash": tip_hash,
        "entries": result.get("entries_checked", 0),
        "valid": bool(result.get("valid", False)),
        "chain_id": "loki-dashboard-audit",
    }


def compute_prefix_hash_in_dir(audit_dir, n_entries: int) -> dict:
    """Recompute the dashboard chain hash after exactly the first
    ``n_entries`` integrity-bearing entries, walking files in mtime
    order across rotations.

    This is what lets the unified cross-chain verifier distinguish
    legitimate append-only GROWTH from TAMPER. A cross-link anchor pins
    ``(tip_hash, entries)`` at link time; later the live chain may have
    grown. Reconciliation recomputes the hash of the first ``n_entries``
    (the anchored prefix) and checks it still reproduces the anchored
    ``tip_hash``. Growth keeps the prefix intact (reproducible); any
    mutation at-or-before the anchor, or truncation below it, makes the
    prefix unreproducible.

    Args:
        audit_dir: Path (str or pathlib.Path) to the Python audit dir.
        n_entries: Number of leading integrity-bearing entries to hash.

    Returns:
        A dict with:
          - found (bool): True if at least ``n_entries`` entries exist
            and the prefix was hashed without a chain break inside it.
          - prefix_hash (str): The chain hash after ``n_entries`` entries
            (or the running hash reached if fewer entries exist / a break
            occurred -- in which case ``found`` is False).
          - entries_available (int): Total integrity-bearing entries seen.
    """
    audit_dir = Path(audit_dir)
    genesis = "0" * 64
    if n_entries <= 0:
        return {"found": True, "prefix_hash": genesis, "entries_available": 0}
    if not audit_dir.exists():
        return {"found": False, "prefix_hash": genesis, "entries_available": 0}
    files, prev_hash, _cp_ok = _chain_files(audit_dir)
    seen = 0
    started = False
    for log_file in files:
        if not started and not _file_has_integrity(str(log_file)):
            continue
        started = True
        try:
            with open(log_file, "r") as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        entry = json.loads(line)
                    except json.JSONDecodeError:
                        return {"found": False, "prefix_hash": prev_hash,
                                "entries_available": seen}
                    stored_hash = entry.pop("_integrity_hash", None)
                    if stored_hash is None:
                        return {"found": False, "prefix_hash": prev_hash,
                                "entries_available": seen}
                    entry_json = json.dumps(entry, sort_keys=True, default=str)
                    expected = _compute_chain_hash(entry_json, prev_hash)
                    if stored_hash != expected:
                        # Chain broke inside the prefix -> not reproducible.
                        return {"found": False, "prefix_hash": prev_hash,
                                "entries_available": seen}
                    prev_hash = stored_hash
                    seen += 1
                    if seen == n_entries:
                        return {"found": True, "prefix_hash": prev_hash,
                                "entries_available": seen}
        except OSError:
            return {"found": False, "prefix_hash": prev_hash,
                    "entries_available": seen}
    # Fewer than n_entries entries exist (truncation below the anchor).
    return {"found": False, "prefix_hash": prev_hash, "entries_available": seen}


def _unified_cli() -> int:
    """Tiny CLI shim so the Node-side unified verifier (or an operator)
    can fetch the Python chain tip / verdict for a given directory as
    JSON. Invoked as:

        python3 autonomy/lib/audit_verify.py tip <audit_dir>
        python3 autonomy/lib/audit_verify.py verify <audit_dir>

    Prints a single JSON object to stdout. Returns process exit code 0
    on a valid chain, 1 on an invalid chain, 2 on usage error. `verify`
    also exits 2 when it checked zero files (missing dir, empty dir, or
    only pre-integrity files): nothing checked is not a verified chain.
    `tip` keeps exiting 0 on an empty chain (src/audit/crosslink.js reads it).
    """
    argv = sys.argv[1:]
    if len(argv) < 2 or argv[0] not in ("tip", "verify", "prefix"):
        print(json.dumps(
            {"error": "usage: audit_verify.py {tip|verify} <audit_dir> "
                      "| prefix <audit_dir> <n_entries>"}))
        return 2
    cmd, audit_dir = argv[0], argv[1]
    if cmd == "tip":
        out = compute_chain_tip_in_dir(audit_dir)
        print(json.dumps(out))
        return 0 if out.get("valid", False) else 1
    if cmd == "prefix":
        if len(argv) < 3:
            print(json.dumps({"error": "prefix requires <n_entries>"}))
            return 2
        try:
            n = int(argv[2])
        except ValueError:
            print(json.dumps({"error": "n_entries must be an integer"}))
            return 2
        out = compute_prefix_hash_in_dir(audit_dir, n)
        print(json.dumps(out))
        return 0 if out.get("found", False) else 1
    out = verify_all_logs_in_dir(audit_dir)
    print(json.dumps(out))
    if not out.get("valid", False):
        return 1
    # `valid` stays True for an empty chain; checking nothing is not a pass.
    return 0 if out.get("files_checked", 0) > 0 else 2


if __name__ == "__main__":
    sys.exit(_unified_cli())
